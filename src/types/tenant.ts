import { KaizenError } from "../core/errors";
import type {
  AkumaClarificationOption,
  AkumaMySqlPoolLike,
  AkumaPgPoolLike,
  AkumaScopeSummary,
  AkumaTruncation,
} from "./akuma";

export type KaiDialect = "postgres" | "mysql" | "mariadb";

/** The surface of a `pg` Pool that tenant() checks at run time. */
export interface KaiPgPool extends AkumaPgPoolLike {
  query(...args: never[]): unknown;
  end(...args: never[]): unknown;
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
}

/** The surface of a `mysql2/promise` pool that tenant() checks at run time. */
export interface KaiMySqlPool extends AkumaMySqlPoolLike {
  query(...args: never[]): unknown;
  execute(...args: never[]): unknown;
  end(...args: never[]): unknown;
  readonly pool: { getConnection(...args: never[]): unknown; promise(...args: never[]): unknown };
}

/** A Pool of `pg`, or a pool of `mysql2/promise`. A client, a connection, a
 * pool cluster, another driver's pool and a function are refused: each run
 * checks out its own connection. */
export type KaiDatabase = KaiPgPool | KaiMySqlPool;

/** The SQL ran on your database inside one tenant. */
export interface KaiCompleted<TRow = Record<string, unknown>> {
  readonly status: "completed";
  readonly rows: TRow[];
  readonly rowCount: number;
  readonly rowCap: number;
  readonly truncation: AkumaTruncation;
  /** The cap was reached: truncation is "exact" or "possible". */
  readonly truncated: boolean;
  /** The statement that ran, exactly as Kaizen verified it. */
  readonly sql: string;
  readonly scopeSummary: AkumaScopeSummary;
}

/** Kai asks which meaning you want. Nothing ran. Only ask() returns it, and
 * only when both hold: your call set clarifications, and the API that you call
 * has tenant clarifications turned on. */
export interface KaiNeedsClarification<TRow = Record<string, unknown>> {
  readonly status: "needs_clarification";
  readonly question: string;
  readonly options: readonly AkumaClarificationOption[];
  readonly expiresAt: string;
  /** Sends the choice. It is a second billed question. */
  answer(optionId: string): Promise<KaiAskResult<TRow>>;
}

/** Kaizen could not prove the statement for this tenant. Nothing ran. */
export interface KaiAbstained {
  readonly status: "abstained";
  readonly code: KaiAbstentionCode;
  /** One sentence for a developer. Not for an end user. */
  readonly hint: string;
}

/** The API refused the question or the statement as it was sent. Sending the
 * same thing again gets the same answer. Nothing ran. */
export interface KaiRejected {
  readonly status: "rejected";
  /** 200 for a rejected reply, else the HTTP status of the refusal. */
  readonly httpStatus: 200 | 400 | 409;
  /** The body's code when it has one, for example "clarification_stale". */
  readonly code?: string;
  /** The API's error text, at most 500 characters, without control characters
   * and credentials. */
  readonly message: string;
  /** Present only when the API sent an id in its own format. */
  readonly requestId?: string;
}

export type KaiAbstentionCode =
  | "tenant_scope_unproven" | "row_bound_unproven" | "reporting_contract_unproven"
  | "join_fanout_unproven" | "model_abstained" | (string & {});

export type KaiAskResult<TRow = Record<string, unknown>> =
  | KaiCompleted<TRow> | KaiNeedsClarification<TRow> | KaiAbstained | KaiRejected;

export type KaiGuardResult<TRow = Record<string, unknown>> =
  | KaiCompleted<TRow> | KaiAbstained | KaiRejected;

export interface KaiAskOptions {
  /** Lets Kai answer with a question. A clarified answer is two billed questions. */
  clarifications?: "stateless";
}

/** Asks and guards for one tenant. It keeps no token and no connection, so you
 * can hold one for as long as you like and call it concurrently. */
export interface KaiTenant {
  readonly tenantId: string;
  /** Asks a question in plain language and runs the proven SQL on your database. */
  ask<TRow = Record<string, unknown>>(prompt: string, options?: KaiAskOptions): Promise<KaiAskResult<TRow>>;
  /** Proves one SELECT that your application wrote and runs it on your database.
   * Verification is not permission to run SQL that an end user wrote. */
  guard<TRow = Record<string, unknown>>(sql: string): Promise<KaiGuardResult<TRow>>;
}

/** Put it in the default branch of a switch over status. */
export function assertNever(value: never): never {
  void value; // Only its type matters. The message must not repeat it.
  throw new KaizenError("This status has no branch", undefined, "INVALID_RESPONSE");
}

/** Calls the handler of the result's status. Every status of the result's type
 * needs a handler, or the call does not compile. */
export function matchStatus<R extends { readonly status: string }, T>(
  result: R,
  handlers: { [S in R["status"]]: (result: Extract<R, { status: S }>) => T },
): T {
  const { status } = result;
  // Own members only: a status named "constructor" must not find Object's.
  const handler: unknown = Object.prototype.hasOwnProperty.call(handlers, status)
    ? handlers[status as R["status"]] : undefined;
  if (typeof handler !== "function") {
    throw new KaizenError("This status has no handler", undefined, "INVALID_RESPONSE");
  }
  return (handler as (value: R) => T)(result);
}
