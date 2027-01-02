import type { KaizenConfig } from "../core/config";
import { KaizenAuthError, KaizenError, KaizenRateLimitError } from "../core/errors";
import type { HttpClient, HttpReply, SendOptions } from "../core/http";
import {
  type Capability, isLocalError, type Learn, localError, type Mint, type Operation, reconfigured, TenantTokenCache,
} from "../core/tokenCache";
import type {
  AkumaClarification, AkumaInteractiveQueryRequest, AkumaInteractiveQueryResponse, AkumaMySqlConnectionLike, AkumaMySqlPoolLike,
  AkumaPgClientLike, AkumaPgPoolLike, AkumaScopeSummary,
} from "../types/akuma";
import type {
  KaiAskOptions, KaiAskResult, KaiCompleted, KaiDialect, KaiGuardResult, KaiMySqlPool, KaiNeedsClarification,
  KaiPgPool, KaiRejected, KaiTenant,
} from "../types/tenant";
import { AkumaClient, isPlainChecker, requestTenantToken, singleStatement, tenantPath } from "./akuma";
import { validScopeSummary } from "./akuma-receipt";
import { answerClarification } from "./akuma-turns";

// Invariants of the tenant handle, and what holds each:
//  K1. Only a completed reply with the full proof touches the pool. `run` is the
//      one function that calls the runner, and its one caller passes it the reply
//      that requireProof accepted. What the SDK decided stands beside a reply, under
//      a `kind`, so no member that the API sends can pass for a decision.
//  K2. A status or a proof that this version does not know throws INVALID_RESPONSE,
//      and so does every HTTP status below 400 but 200. No redirect is followed, and a
//      reply that fetch got by following one is refused, so the status is the one of
//      the route that was asked.
//  K3. A request for a tenant carries only a token that was minted for that tenant,
//      for the configured source, by the same configuration generation. checkMint
//      and the token cache hold it.
//  K4. One mint at most is open per generation, capability and tenant (the cache).
//  K5. A failed mint is never stored, and an old token replaces one only after a
//      transient failure (the cache). A mint that was refused is a refusal also when
//      its body does not arrive (statusDecides).
//  K6. The stored tokens and the open mint requests are bounded (the cache).
//  K7. No text that the API sent reaches the caller with the configured key, a
//      tenant token or a clarification token in it. `send` registers the credentials
//      of a body before anything validates the body, and those of a mint reach every
//      call that waited for it. Each call has a registry of its own, and answer() starts
//      with what its question has seen. Every value and every error leaves through the
//      safe* functions, and a refused mint shows no text of the API at all. Two things
//      are the caller's own and pass unchanged: the rows, and the errors of the run on
//      the caller's database.
//  K8. The SQL that runs is the reply's, never the caller's text.
//  K9. After a reset of the client, a call that began before it sends nothing more
//      and begins no work on the database. Work that had begun there is finished.
//      op.check() stands after every wait, before every request and around the
//      checkout of the connection. perform() is the promise that the caller holds, and
//      checks last, in the step that settles it.

/** The cap that the server gives a request without maxRows. */
export const HANDLE_ROW_CAP = 1000;
/** The largest offset that the server's row bound accepts: ten digits. */
export const HANDLE_MAX_OFFSET = 9_999_999_999;

const MAX_MESSAGE = 500;
const MAX_CLARIFICATION_TEXT = 2000;
// A shorter secret is compared as a whole. Searched for, it would match everywhere.
const MIN_SEARCHED_SECRET = 8;

const invalidRequest = (message: string) => new KaizenError(message, undefined, "INVALID_REQUEST");
const mismatch = (reply: "mint" | "clarification" | "completed", term: string) =>
  localError(`The ${reply} reply does not match this request: ${term}`, "INVALID_RESPONSE");
const unknownReply = () => localError("The API sent a reply that this version of the SDK does not know", "INVALID_RESPONSE");

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Confidentiality.

const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
const CREDENTIAL_SHAPES = [/kz[tc]_v1\.[\w.~+/=-]+/g, /kz_[A-Za-z0-9]+_[\w-]{8,}/g, /Bearer \S+/g];

/** A credential as it was sent, and as safeText leaves it. */
const formsOf = (secret: string) => [secret, secret.replace(CONTROLS, "")].filter(form => form !== "");

/** The credentials that one call has seen. */
export class Secrets {
  private readonly whole = new Set<string>();
  private readonly searched = new Set<string>();

  /** learn hears of each credential that is added later. */
  constructor(apiKey: string, private readonly learn: Learn = () => undefined) {
    for (const form of formsOf(apiKey)) this.searched.add(form);
  }

  add(secret: string): void {
    for (const form of formsOf(secret)) {
      this.whole.add(form);
      if (form.length >= MIN_SEARCHED_SECRET) this.searched.add(form);
    }
    this.learn(secret);
  }

  /** A registry of its own that knows what this one knows now. */
  snapshot(): Secrets {
    const own = new Secrets("");
    for (const form of this.whole) own.whole.add(form);
    for (const form of this.searched) own.searched.add(form);
    return own;
  }

  in(text: string): boolean {
    return this.whole.has(text) || [...this.searched].some(secret => text.includes(secret)) ||
      CREDENTIAL_SHAPES.some(shape => text.search(shape) >= 0);
  }

  /** The text with one marker for each stretch that credentials cover. */
  redact(text: string): string {
    const found: [from: number, to: number][] = [];
    for (const secret of this.searched) {
      for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) found.push([at, at + secret.length]);
    }
    for (const shape of CREDENTIAL_SHAPES) {
      for (const match of text.matchAll(shape)) found.push([match.index as number, (match.index as number) + match[0].length]);
    }
    found.sort(([a], [b]) => a - b);
    let out = "";
    let end = 0;
    for (const [from, to] of found) {
      if (from >= end) out += `${text.slice(end, from)}[redacted]`;
      end = Math.max(end, to);
    }
    return out + text.slice(end);
  }
}

/** A text of the API for the caller to read. The order matters: a control character
 * can split a credential, and a cut can leave a part that no search finds. */
export function safeText(value: unknown, max: number, secrets: Secrets, fallback: string): string {
  if (typeof value !== "string") return fallback;
  // The second replacement drops half of a pair that the cut divided.
  const text = secrets.redact(value.replace(CONTROLS, "")).slice(0, max).replace(/[\ud800-\udbff]$/, "");
  return secrets.in(text) ? fallback : text;
}

export function safeRequestId(value: unknown, secrets: Secrets): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9-]{1,64}$/.test(value) && !secrets.in(value) ? value : undefined;
}

export function safeCode(value: unknown, secrets: Secrets): string | undefined {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) && !secrets.in(value) ? value : undefined;
}

/** A date in ISO form, or undefined. */
export function safeExpiry(value: unknown, secrets: Secrets): string | undefined {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || secrets.in(value)) return undefined;
  const expiry = new Date(value).toISOString();
  return secrets.in(expiry) ? undefined : expiry;
}

/** An option's id unchanged, or undefined. The API finds the option by these bytes. */
export function safeOptionId(value: unknown, secrets: Secrets): string | undefined {
  if (typeof value !== "string" || value === "" || value.search(CONTROLS) >= 0 || secrets.in(value)) return undefined;
  return new TextEncoder().encode(value).length <= 64 ? value : undefined;
}

export function safeRetryAfter(value: unknown): number | undefined {
  return typeof value === "number" && value >= 0 && value <= 86_400 ? value : undefined;
}

/** A copy of an error body with safe names, safe texts and safe codes. Whatever is
 * nested below the fourth level, or comes after the 32nd member, is left out. */
export function safeData(value: unknown, secrets: Secrets): Record<string, unknown> | undefined {
  const copy = (node: unknown, level: number): unknown => {
    if (typeof node === "string") return safeText(node, MAX_MESSAGE, secrets, "[redacted]");
    if (node === null || typeof node === "number" || typeof node === "boolean") return node;
    if (typeof node !== "object" || level > 4) return undefined;
    if (Array.isArray(node)) return node.slice(0, 32).map(item => copy(item, level + 1)).filter(item => item !== undefined);
    return Object.fromEntries(Object.entries(node)
      .filter(([name]) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) && !secrets.in(name)).slice(0, 32)
      .map(([name, item]) => [name, name === "code" ? safeCode(item, secrets) : copy(item, level + 1)])
      .filter(([, item]) => item !== undefined));
  };
  return isObject(value) ? copy(value, 1) as Record<string, unknown> : undefined;
}

// The codes that this SDK sets itself. Any other code came from the API.
const SDK_CODES: ReadonlySet<string | undefined> = new Set([
  "INVALID_REQUEST", "INVALID_RESPONSE", "INVALID_JSON", "NETWORK", "TIMEOUT", "CANCELED", "AUTH_ERROR", "RATE_LIMIT",
  "VERIFY_NOT_ENABLED",
]);

/** An error that the caller may see, in place of one that can quote the API. A refusal
 * of the mint route keeps nothing of the body but its code: the text can name what
 * belongs to another tenant, which no search for credentials finds. */
function safeError(error: unknown, secrets: Secrets, mint = false): KaizenError {
  if (isLocalError(error)) return error;
  const text = (fallback: string) => safeText((error as Partial<Error> | undefined)?.message, MAX_MESSAGE, secrets, fallback);
  if (!(error instanceof KaizenError)) return new KaizenError(text("Unexpected error"));
  const { code } = error;
  const status = Number.isInteger(error.status) && (error.status as number) >= 100 && (error.status as number) <= 599
    ? error.status : undefined;
  // Any number, because a status that is not shown has a body too.
  const message = mint && error.status !== undefined && error.status >= 400
    ? `Minting a tenant token failed with HTTP status ${error.status}.` : text("Request failed");
  const requestId = safeRequestId(error.requestId, secrets);
  const bodyCode = safeCode(error.data?.code, secrets);
  // The parsers attach the whole reply to an INVALID_RESPONSE.
  const data = error.code === "INVALID_RESPONSE" ? undefined
    : mint ? bodyCode === undefined ? undefined : { code: bodyCode } : safeData(error.data, secrets);
  if (error instanceof KaizenAuthError) return new KaizenAuthError(message, requestId, data);
  if (error instanceof KaizenRateLimitError) {
    return new KaizenRateLimitError(message, safeRetryAfter(error.retryAfter), requestId, data);
  }
  return new KaizenError(message, status, SDK_CODES.has(code) ? code : safeCode(code, secrets), requestId, data);
}

/** Registers every credential of a body: the clarification token that any reply can
 * have, and the token of a mint. One that is too short to search for ends the call, with
 * nothing of the reply shown. An empty one is an ordinary malformed reply. */
function register(secrets: Secrets, reply: unknown, mint: boolean): void {
  if (!isObject(reply)) return;
  const { token, clarification } = reply;
  const found = ([
    ["mint", mint ? token : undefined], ["clarification", isObject(clarification) ? clarification.clarificationToken : undefined],
  ] as const).filter((entry): entry is ["mint" | "clarification", string] => typeof entry[1] === "string" && entry[1] !== "");
  for (const [, credential] of found) secrets.add(credential);
  const short = found.find(([, credential]) => credential.replace(CONTROLS, "").length < MIN_SEARCHED_SECRET);
  if (short) throw mismatch(short[0], "token");
}

// The proof.

const asciiLower = (text: string) => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

/** Whether a mint reply is for this source and a policy that the handle supports. */
function checkMint(reply: unknown, sourceId: string): void {
  const { token, sourceId: source, mode, expiresAt } = isObject(reply) ? reply : {} as Record<string, unknown>;
  // Visible ASCII, so that the token cannot break the header it is sent in.
  if (typeof token !== "string" || !/^kzt_v1\.[\x21-\x7e]+$/.test(token)) throw mismatch("mint", "token");
  if (typeof source !== "string" || asciiLower(source) !== asciiLower(sourceId)) throw mismatch("mint", "source");
  if (mode !== "column_scope") throw mismatch("mint", "policy mode");
  if (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) throw mismatch("mint", "expiry");
}

/** Refuses a clarification with a term that the handle cannot use. It stands before the
 * parser, which refuses some of these terms with a text of its own. */
function checkClarification(clarification: unknown, secrets: Secrets): void {
  const { kind, clarificationToken: token, options, expiresAt } = isObject(clarification) ? clarification : {} as Record<string, unknown>;
  const refuse = (term: string) => mismatch("clarification", term);
  const named = (option: unknown) => isObject(option) && safeOptionId(option.id, secrets)?.trim(); // no blank id either
  if (kind !== "tenant_stateless") throw refuse("kind");
  if (typeof token !== "string" || token.trim() === "") throw refuse("token");
  if (Array.isArray(options) && !options.every(named)) throw refuse("option id");
  if (safeExpiry(expiresAt, secrets) === undefined) throw refuse("expiry");
}

export interface ProofTerms {
  readonly dialect: KaiDialect;
  /** The text that guard() sent. Absent for ask(). */
  readonly sql?: string;
  readonly secrets: Secrets;
}

function holdsSecret(value: unknown, secrets: Secrets): boolean {
  if (typeof value === "string") return secrets.in(value);
  return typeof value === "object" && value !== null &&
    Object.entries(value).some(([name, item]) => secrets.in(name) || holdsSecret(item, secrets));
}

/** Throws unless a completed reply proves the request that the handle sent. The
 * parser has checked that the reply is well formed. It accepts the proof of every
 * request that the API serves, and the handle sends only two of them. */
function requireProof(reply: AkumaInteractiveQueryResponse, { dialect, sql: sent, secrets }: ProofTerms): void {
  const { tenantScope: scope, rowBound, scopeSummary, result } = reply;
  const mysql = dialect !== "postgres";
  const refuse = (term: string) => mismatch("completed", term);
  if ((reply.code !== undefined && reply.code !== "") || (result?.error !== undefined && result.error !== "")) {
    throw refuse("error member");
  }
  if (!scope || scope.mode !== "column_ast" || scope.rlsArmed !== false || scope.scopedTables + scope.sharedReferenceTables < 1) {
    throw refuse("policy mode");
  }
  if (reply.reporting?.timezone !== undefined) throw refuse("time zone");
  if (!isPlainChecker(scope.checker, mysql)) throw refuse("checker");

  if (!rowBound || rowBound.probeRequested !== false || rowBound.probe !== false ||
      (rowBound.rebound !== undefined && rowBound.rebound !== false)) throw refuse("row bound");
  const { source, cap, sqlLimit, offset } = rowBound;
  const offsetOk = offset === undefined || (Number.isSafeInteger(offset) && offset >= 0 && offset <= HANDLE_MAX_OFFSET);
  const limitOk = cap === HANDLE_ROW_CAP && Number.isInteger(sqlLimit) && sqlLimit >= 1 && sqlLimit <= cap;
  // The caller brought the statement, or the model wrote its LIMIT, or the server
  // appended one. The server appends the cap itself, and next to an offset only on
  // PostgreSQL.
  const sourceOk = sent !== undefined ? source === "saved"
    : source === "query" || (source === "injected" && sqlLimit === cap && (!mysql || offset === undefined));
  if (!offsetOk || !limitOk || !sourceOk) throw refuse("row bound");

  if (!validScopeSummary(scopeSummary) || holdsSecret(scopeSummary, secrets)) throw refuse("scope summary");
  const sql = result?.sql;
  if (typeof sql !== "string" || !isOneStatement(sql) || (sent !== undefined && sql !== sent) || secrets.in(sql)) {
    throw refuse("sql");
  }
}

function isOneStatement(sql: string): boolean {
  try {
    return singleStatement(sql) === sql;
  } catch {
    return false;
  }
}

/** What the tests replace or watch. Not part of the package's exports. */
export const tenantInternals = { now: () => performance.now(), checkMint, requireProof };

// The caller's pool.

const has = (value: unknown, ...names: string[]): boolean =>
  names.every(name => typeof (value as Record<string, unknown> | null | undefined)?.[name] === "function");

// These two accept every object with the members that the handle uses. They cannot
// prove that an object is the driver's own, so checkout() checks each connection.
function isPgPool(db: unknown): db is KaiPgPool {
  return typeof db === "object" && has(db, "connect", "query", "end") && !has(db, "release") &&
    ["totalCount", "idleCount", "waitingCount"].every(name => typeof (db as Record<string, unknown>)[name] === "number");
}

function isMySqlPool(db: unknown): db is KaiMySqlPool {
  return typeof db === "object" && has(db, "getConnection", "query", "execute", "end") && !has(db, "promise") &&
    typeof (db as KaiMySqlPool).pool === "object" && has((db as KaiMySqlPool).pool, "getConnection", "promise");
}

function describe(db: unknown): string {
  if (typeof db === "function") return "a function, as postgres.js gives you";
  if (typeof db !== "object" || db === null) return `a value of type ${typeof db}`;
  if (isPgPool(db)) return "a pg Pool";
  if (isMySqlPool(db)) return "a mysql2/promise pool";
  if (has(db, "release")) return "one connection of a pool";
  if (has(db, "promise")) return "an object of mysql2's callback API";
  const name: unknown = db.constructor?.name;
  return typeof name === "string" && name !== "" && name !== "Object" ? `an object of the class ${name}` : "another object";
}

const EXCLUSIVE = "because every call checks out its own connection.";

function requirePool(dialect: KaiDialect, db: unknown): void {
  if (dialect === "postgres") {
    if (!isPgPool(db)) {
      throw invalidRequest(`db must be a pg Pool for PostgreSQL, not ${describe(db)}. ` +
        `A Client, a pool client and a function are not accepted, ${EXCLUSIVE}`);
    }
  } else if (!isMySqlPool(db)) {
    throw invalidRequest(`db must be a mysql2/promise pool for MySQL and MariaDB, not ${describe(db)}. ` +
      `A connection, a pool cluster, a pool of the callback API and a pool of another driver are not accepted, ${EXCLUSIVE}`);
  }
}

/** Gives back a connection that nothing was sent on. A connection that is not well
 * formed cannot be trusted, so it is closed when it can be. No failure of a call
 * here replaces the error that the handle is about to throw. */
function dispose(connection: unknown, wellFormed: boolean, reason: KaizenError): void {
  const did = (name: "release" | "destroy", ...args: unknown[]): boolean => {
    if (!has(connection, name)) return false;
    try {
      const done = (connection as Record<string, (...args: unknown[]) => unknown>)[name](...args);
      Promise.resolve(done).catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  };
  if (wellFormed) {
    if (!did("release")) did("destroy");
  } else if (!did("destroy")) {
    did("release", reason);
  }
}

/** What the runner gets in place of the pool. It takes one connection for one run,
 * and none for a call that began before a reset. */
function checkout(op: Operation, dialect: KaiDialect, db: unknown): AkumaPgPoolLike | AkumaMySqlPoolLike {
  const mysql = dialect !== "postgres";
  const take = async () => {
    op.check();
    let connection: unknown;
    try {
      connection = await (mysql ? (db as KaiMySqlPool).getConnection() : (db as KaiPgPool).connect());
    } catch (error) {
      op.check();
      throw error;
    }
    const wellFormed = has(connection, "query", "release") && (!mysql || has(connection, "destroy"));
    try {
      op.check();
      if (!wellFormed) {
        throw invalidRequest(`The pool gave a connection that is not one of ${mysql ? "mysql2/promise" : "pg"}. Nothing was run on it.`);
      }
    } catch (error) {
      dispose(connection, wellFormed, error as KaizenError);
      throw error;
    }
    return connection as AkumaPgClientLike & AkumaMySqlConnectionLike; // from here the run belongs to the runner
  };
  // The runner reads the configuration of a MySQL pool through `pool`.
  return mysql ? { getConnection: take, pool: (db as KaiMySqlPool).pool } as AkumaMySqlPoolLike : { connect: take };
}

// The handle.

const HINTS: ReadonlyMap<string, string> = new Map([
  ["row_bound_unproven", "Add a plain LIMIT of at most 1000 as the last clause of the statement."],
  ["tenant_scope_unproven",
    "Every tenant table in the statement needs the tenant column compared to this tenant's value as a literal."],
  ["join_fanout_unproven", "A join can repeat rows before an aggregate. Aggregate in a subquery first, then join."],
  ["reporting_contract_unproven", "The statement does not follow the source's reporting contract."],
  ["model_abstained", "Kai did not answer this question. kai unanswered lists such questions."],
]);

/** One question or one statement, on its way to an answer. */
interface Call {
  readonly op: Operation;
  readonly tenantId: string;
  readonly secrets: Secrets;
  /** ask() and answer(). */
  readonly question?: AkumaInteractiveQueryRequest;
  /** guard(). */
  readonly sql?: string;
}

/** A refusal that the SDK built from an HTTP error, or a reply that nobody has judged. */
type Exchanged =
  | { readonly kind: "sdk_rejected"; readonly result: KaiRejected }
  | { readonly kind: "api_reply"; readonly reply: AkumaInteractiveQueryResponse };

/** A result without a run, or the reply whose SQL may run. */
type Judged<TRow> =
  | { readonly kind: "result"; readonly result: Exclude<KaiAskResult<TRow>, KaiCompleted<TRow>> }
  | { readonly kind: "proven"; readonly reply: AkumaInteractiveQueryResponse };

/** The calls of one client. KaizenClient keeps it. */
export interface TenantHandles {
  open(tenantId: string): KaiTenant;
  /** Drops every token. The client calls it when its key or its base URL changes. */
  reset(): void;
}

export function tenantHandles(config: KaizenConfig, http: HttpClient, snapshot: () => Operation): TenantHandles {
  // Read once, so that a later change of the caller's object changes nothing.
  const { sourceId = "", dialect = "postgres", db, rlsSetting, timeoutMs = 5000, tokenTtlSeconds = 300, tokenCacheSize = 1000 } = config;
  const missing = (["sourceId", "dialect", "db"] as const).find(name => !config[name]);
  const wireDialect = dialect === "postgres" ? "postgres" : "mysql";

  /** Sends one request, and registers the credentials of the answer before anyone reads
   * it. options.refused hears of a 401 before that, because what the body holds can end the call. */
  const send = async (
    { op, secrets }: Pick<Call, "op" | "secrets">, bearer: string, path: string, body: unknown, options: SendOptions,
  ): Promise<unknown> => {
    const isMint = path.endsWith("/tenant-tokens");
    op.check();
    let reply: HttpReply;
    try {
      reply = await http.sendWith(op, bearer, path, body, options);
    } catch (error) {
      if (error instanceof KaizenError) register(secrets, error.data, isMint);
      throw error;
    }
    // A 202, for one, says that nothing is decided yet, whatever its body claims.
    if (reply.status !== 200) throw unknownReply();
    register(secrets, reply.body, isMint);
    return reply.body;
  };
  const posting = (post: (path: string, body: unknown) => Promise<unknown>) => ({ post }) as unknown as HttpClient;

  const mint: Mint = async (op, capability, tenantId, signal, learn) => {
    const secrets = new Secrets(op.apiKey, learn);
    try {
      const checked = posting(async (path, body) => {
        const reply = await send({ op, secrets }, op.apiKey, path, body, { signal, statusDecides: true });
        tenantInternals.checkMint(reply, sourceId);
        return reply;
      });
      const { token } = await requestTenantToken(checked, tenantPath(sourceId, "tenant-tokens"), {
        tenantValue: tenantId, ttlSeconds: tokenTtlSeconds, allowSqlVerify: capability === "guard",
      });
      return token;
    } catch (error) {
      throw safeError(error, secrets, true);
    }
  };
  const cache = new TenantTokenCache(mint, {
    ttlSeconds: tokenTtlSeconds, size: tokenCacheSize, now: () => tenantInternals.now(),
  });

  /** Sends the call's request. A token that the API refuses is replaced once. */
  const exchange = async (call: Call): Promise<Exchanged> => {
    const { op, tenantId, secrets, question, sql } = call;
    const capability: Capability = question ? "ask" : "guard";
    for (let retry = false; ; retry = true) {
      // Outside the try: a refusal of the mint is no judgment of the question.
      const minted = await cache.get(op, capability, tenantId, credential => secrets.add(credential));
      secrets.add(minted.token); // one from the cache was learned by an earlier call
      const client = new AkumaClient(posting(async (path, body) => {
        cache.requireLife(minted);
        const reply = await send(call, minted.token, path, body, { refused: () => cache.evict(op, capability, tenantId, minted.token) });
        if (isObject(reply) && reply.status === "needs_clarification") {
          // The answer to a clarification does not ask for another one.
          if (question?.clarifications !== "stateless") throw unknownReply();
          checkClarification(reply.clarification, secrets);
        }
        return reply;
      }));
      try {
        const reply = await (question ? client.queryInteractive(question)
          : client.verifyTenantSql({ sql: sql as string, dialect: wireDialect }));
        op.check();
        return { kind: "api_reply", reply };
      } catch (error) {
        op.check();
        if (!(error instanceof KaizenError)) throw error;
        const code = error.data?.code;
        if (error.status === 401 && !retry) continue;
        if (error.status === 400 || (error.status === 409 && question?.clarificationReply && code === "clarification_stale")) {
          const requestId = safeRequestId(error.requestId, secrets);
          const safe = safeCode(code, secrets);
          return {
            kind: "sdk_rejected",
            result: {
              status: "rejected", httpStatus: error.status, ...(safe !== undefined && { code: safe }),
              message: safeText(error.data?.error, MAX_MESSAGE, secrets, "The API refused the request."),
              ...(requestId !== undefined && { requestId }),
            },
          };
        }
        if (!question && error.status === 403 && code === "verify_not_enabled") {
          throw new KaizenError("SQL verification is not enabled on this API.", 403, "VERIFY_NOT_ENABLED", error.requestId, error.data);
        }
        throw error;
      }
    }
  };

  /** The result for a clarification that checkClarification and the parser accepted. */
  const clarified = <TRow>(
    { op: asked, tenantId, secrets }: Call, question: AkumaInteractiveQueryRequest, reply: AkumaInteractiveQueryResponse,
  ): KaiNeedsClarification<TRow> => {
    const clarification = reply.clarification as AkumaClarification;
    const seen = secrets.snapshot(); // this clarification's token is in it
    return {
      status: "needs_clarification",
      question: safeText(clarification.question, MAX_CLARIFICATION_TEXT, secrets, "Which one do you mean?"),
      options: clarification.options.map(({ id, label }) => (
        { id, label: safeText(label, MAX_CLARIFICATION_TEXT, secrets, "This option has no text that can be shown.") })),
      expiresAt: safeExpiry(clarification.expiresAt, secrets) as string,
      // The token stays in this closure.
      answer: optionId => perform<TRow>(() => {
        const op = snapshot();
        if (op.generation !== asked.generation) throw reconfigured();
        // A registry for this answer alone, so that no answer changes what another one shows. The key is the same.
        return { op, tenantId, secrets: seen.snapshot(), question: answerClarification(question, reply, optionId) };
      }),
    };
  };

  const judge = <TRow>(call: Call, exchanged: Exchanged): Judged<TRow> => {
    const { secrets, question, sql } = call;
    if (exchanged.kind === "sdk_rejected") return { kind: "result", result: exchanged.result };
    const { reply } = exchanged;
    const code = safeCode(reply.code, secrets);
    switch (reply.status) {
      case "completed":
        tenantInternals.requireProof(reply, { dialect, sql, secrets });
        return { kind: "proven", reply };
      case "abstained":
        if (code === undefined) break;
        return {
          kind: "result",
          result: { status: "abstained", code, hint: HINTS.get(code) ?? "Kaizen could not prove this statement for the tenant." },
        };
      case "needs_clarification":
        if (!question) break;
        return { kind: "result", result: clarified<TRow>(call, question, reply) };
      case "rejected":
        if (!question) break;
        return {
          kind: "result",
          result: {
            status: "rejected", httpStatus: 200, ...(code !== undefined && { code }),
            message: safeText(reply.result?.error, MAX_MESSAGE, secrets, "The API refused the request."),
          },
        };
    }
    throw unknownReply();
  };

  const run = async <TRow>({ op, tenantId }: Call, reply: AkumaInteractiveQueryResponse): Promise<KaiCompleted<TRow>> => {
    const { rows, rowCount, rowCap, truncation, truncated } = await new AkumaClient(http)
      .executeVerifiedResult<TRow>(reply, checkout(op, dialect, db), { tenantId, rlsSetting, timeoutMs });
    return {
      status: "completed", rows, rowCount, rowCap: rowCap as number, truncation, truncated,
      sql: (reply.result as { sql: string }).sql, scopeSummary: reply.scopeSummary as AkumaScopeSummary,
    };
  };

  /** One call from its start to its end. An error of begin is the SDK's own. */
  const perform = async <TRow>(begin: () => Call): Promise<KaiAskResult<TRow>> => {
    const call = begin();
    let outcome: Judged<TRow>;
    try {
      const exchanged = await exchange(call);
      call.op.check();
      outcome = judge<TRow>(call, exchanged);
    } catch (error) {
      call.op.check(); // an error of an old generation is no answer either
      throw safeError(error, call.secrets);
    }
    // Outside the try: an error of the caller's own database is passed on as it is.
    return outcome.kind === "proven" ? run<TRow>(call, outcome.reply) : outcome.result;
  };

  const start = (tenantId: string) => {
    const op = snapshot();
    return { op, tenantId, secrets: new Secrets(op.apiKey) };
  };

  return {
    reset: () => cache.clear(),
    open(tenantId) {
      const inRange = (name: string, value: unknown, min: number, max: number) => {
        if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
          throw invalidRequest(`${name} must be a whole number from ${min} to ${max}`);
        }
      };
      if (typeof window !== "undefined") {
        throw invalidRequest("tenant() is for a server. A browser must never hold the API key or the database pool.");
      }
      if (missing) throw invalidRequest(`tenant() needs ${missing}. Pass it to createClient.`);
      if (typeof sourceId !== "string") throw invalidRequest("sourceId must be a string");
      if (!["postgres", "mysql", "mariadb"].includes(dialect)) throw invalidRequest("dialect must be postgres, mysql or mariadb");
      if (typeof tenantId !== "string" || tenantId === "" || tenantId.includes("\0")) {
        throw invalidRequest("The tenant id must be a string that is not empty and has no NUL");
      }
      if (rlsSetting && dialect !== "postgres") {
        throw invalidRequest("rlsSetting is PostgreSQL only. MySQL and MariaDB have no row-level security.");
      }
      requirePool(dialect, db);
      inRange("timeoutMs", timeoutMs, 1, 300_000);
      inRange("tokenTtlSeconds", tokenTtlSeconds, 60, 3600);
      inRange("tokenCacheSize", tokenCacheSize, 1, 10_000);

      return Object.freeze<KaiTenant>({
        tenantId,
        ask: <TRow>(prompt: string, options?: KaiAskOptions) => perform<TRow>(() => {
          if (typeof prompt !== "string") throw invalidRequest("The question must be a string");
          const clarifications = options?.clarifications;
          return {
            ...start(tenantId),
            question: { dialect: wireDialect, mode: "sql-only", prompt, ...(clarifications !== undefined && { clarifications }) },
          };
        }),
        guard: <TRow>(text: string) => perform<TRow>(() => {
          let sql = typeof text === "string" ? text.trim() : "";
          if (sql.endsWith(";")) sql = sql.slice(0, -1).trimEnd();
          if (sql === "") throw invalidRequest("guard() needs one SQL statement");
          return { ...start(tenantId), sql };
        }) as Promise<KaiGuardResult<TRow>>,
      });
    },
  };
}
