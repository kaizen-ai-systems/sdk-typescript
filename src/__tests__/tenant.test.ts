import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AkumaClient, DEFAULT_ROW_CAP } from "../clients/akuma";
import { HANDLE_MAX_OFFSET, HANDLE_ROW_CAP, type ProofTerms, Secrets, tenantInternals } from "../clients/tenant";
import type { KaizenConfig } from "../core/config";
import { KaizenAuthError, KaizenError, KaizenRateLimitError } from "../core/errors";
import { HttpClient } from "../core/http";
import type { AkumaInteractiveQueryResponse } from "../types/akuma";
import type { KaiDatabase, KaiDialect, KaiNeedsClarification } from "../types/tenant";
import {
  type Answer, bound, clarification, clientOn, completed, type CountingPool, countingPool, deferred, failure, FakeApi, KEY,
  mintReply, scope, type Sent, settle, SOURCE, SQL, summary, watchRejections,
} from "./tenant_fixtures";

watchRejections({ beforeAll, afterAll });

const DIALECTS: KaiDialect[] = ["postgres", "mysql", "mariadb"];
const METHODS = ["ask", "guard"] as const;
type Method = (typeof METHODS)[number];

let api: FakeApi;
beforeEach(() => { api = new FakeApi(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function setup(dialect: KaiDialect = "postgres", more: KaizenConfig = {}) {
  const pool = countingPool(dialect);
  const client = clientOn(pool, dialect, more);
  const tenant = client.tenant("org_acme");
  const call = (method: Method) => method === "ask" ? tenant.ask("How many orders?") : tenant.guard(SQL);
  return { pool, client, tenant, call };
}

const untouched = (pool: CountingPool) => { expect(pool.calls).toEqual([]); expect(pool.log).toEqual([]); };
const answer = (status: number, body: unknown, headers?: Record<string, string>) => (): Answer => ({ status, body, headers });

describe("tenant()", () => {
  const good = (dialect: KaiDialect = "postgres"): KaizenConfig =>
    ({ apiKey: KEY, sourceId: SOURCE, dialect, db: countingPool(dialect).db });
  const open = (config: KaizenConfig, tenants: unknown[] = ["org_acme"]) => failure(async () => {
    clientOn({ db: undefined } as unknown as CountingPool, "postgres", { sourceId: undefined, dialect: undefined, db: undefined, ...config })
      .tenant(tenants[0] as string);
    return "accepted";
  });

  it.each(DIALECTS)("accepts the counting pool of %s, makes no request and touches nothing", (dialect) => {
    const { pool, tenant } = setup(dialect);
    expect(tenant.tenantId).toBe("org_acme");
    expect(Object.keys(tenant).sort()).toEqual(["ask", "guard", "tenantId"]);
    expect(Object.isFrozen(tenant)).toBe(true);
    expect(api.sent).toEqual([]);
    untouched(pool);
  });

  it.each(["sourceId", "dialect", "db"] as const)("names a missing %s", async (name) => {
    const error = await open({ ...good(), [name]: undefined });
    expect(error).toMatchObject({ code: "INVALID_REQUEST", message: `tenant() needs ${name}. Pass it to createClient.` });
  });

  it.each([undefined, null, 7, "", "a\0b", {}])("refuses the tenant id %j", async (tenantId) => {
    expect(await open(good(), [tenantId])).toMatchObject({ code: "INVALID_REQUEST" });
  });

  it.each([
    ["timeoutMs", 1, 300_000], ["tokenTtlSeconds", 60, 3600], ["tokenCacheSize", 1, 10_000],
  ] as const)("holds %s between %i and %i", async (name, min, max) => {
    for (const value of [min, max]) {
      expect(clientOn(countingPool("postgres"), "postgres", { [name]: value }).tenant("a").tenantId).toBe("a");
    }
    for (const value of [min - 1, max + 1, min + 0.5, Number.NaN, "60"]) {
      expect(await open({ ...good(), [name]: value })).toMatchObject({ code: "INVALID_REQUEST", message: expect.stringContaining(name) });
    }
  });

  it("refuses rlsSetting without PostgreSQL, another dialect and a pool of the other family", async () => {
    expect((await open({ ...good("mysql"), rlsSetting: "app.current_tenant" })).message).toContain("PostgreSQL only");
    expect((await open({ ...good(), dialect: "sqlite" as KaiDialect })).message).toContain("dialect must be");
    expect((await open({ ...good(), db: countingPool("mysql").db })).message)
      .toMatch(/^db must be a pg Pool for PostgreSQL, not a mysql2\/promise pool\./);
    expect((await open({ ...good("mariadb"), db: countingPool("postgres").db })).message)
      .toMatch(/^db must be a mysql2\/promise pool for MySQL and MariaDB, not a pg Pool\./);
    expect((await open({ ...good(), db: (() => undefined) as unknown as KaiDatabase })).message).toContain("postgres.js");
  });

  it("needs every member of the pool", async () => {
    for (const dialect of ["postgres", "mysql"] as const) {
      const db = countingPool(dialect).db as unknown as Record<string, unknown>;
      for (const name of Object.keys(db)) {
        expect(await open({ ...good(dialect), db: { ...db, [name]: undefined } as unknown as KaiDatabase }), `${dialect} without ${name}`)
          .toMatchObject({ code: "INVALID_REQUEST" });
      }
      const extra = dialect === "postgres" ? "release" : "promise";
      expect(await open({ ...good(dialect), db: { ...db, [extra]: () => undefined } as unknown as KaiDatabase }))
        .toMatchObject({ code: "INVALID_REQUEST" });
    }
  });

  it("refuses a browser", async () => {
    const config = good();
    vi.stubGlobal("window", {});
    expect((await open(config)).message).toContain("for a server");
  });

  it("reads the configuration once", async () => {
    const pool = countingPool("postgres");
    const config: KaizenConfig = { baseUrl: "https://api.example.com", apiKey: KEY, sourceId: SOURCE, dialect: "postgres", db: pool.db };
    const client = new (await import("../client")).KaizenClient(config);
    config.sourceId = "another";
    config.db = undefined;
    expect(await client.tenant("a").ask("q")).toMatchObject({ status: "completed" });
    expect(api.of("mint")[0].url).toContain(SOURCE);
  });

  it("works through a Proxy, and shows no token on the client, the handle or a result", async () => {
    api.ask = () => ({ body: clarification() });
    const { client } = setup();
    const tenant = new Proxy(client, {}).tenant("org_acme");
    const result = await tenant.ask("q", { clarifications: "stateless" });
    expect(result.status).toBe("needs_clarification");
    for (const value of [client, tenant, result]) expect(JSON.stringify(value)).not.toMatch(/kz[tc]_v1\./);
  });
});

describe("the requests", () => {
  it.each(DIALECTS)("of %s", async (dialect) => {
    api.ask = () => ({ body: completed(dialect, "ask") });
    const { call } = setup(dialect);
    await Promise.all([call("ask"), call("guard")]);
    await call("ask");
    const wire = dialect === "postgres" ? "postgres" : "mysql";
    expect(api.of("ask").map(sent => sent.text)).toEqual(Array(2).fill(`{"dialect":"${wire}","mode":"sql-only","prompt":"How many orders?"}`));
    expect(api.of("guard").map(sent => sent.body)).toEqual([{ sql: SQL, dialect: wire }]);
    expect(api.of("mint").map(sent => sent.body)).toEqual([
      { tenantValue: "org_acme", ttlSeconds: 300 }, { tenantValue: "org_acme", ttlSeconds: 300, allowSqlVerify: true },
    ]);
    expect(api.of("mint").map(sent => sent.bearer)).toEqual([KEY, KEY]);
    expect(api.of("ask").map(sent => sent.bearer)).toEqual(["kzt_v1.token-1", "kzt_v1.token-1"]);
    expect(api.of("guard").map(sent => sent.bearer)).toEqual(["kzt_v1.token-2"]);
  });

  it.each([
    ["  SELECT 1 LIMIT 1\n", "SELECT 1 LIMIT 1"], ["SELECT 1 LIMIT 1;", "SELECT 1 LIMIT 1"],
    ["SELECT 1 LIMIT 1 \t; \n", "SELECT 1 LIMIT 1"], ["SELECT 1 LIMIT 1;;", "SELECT 1 LIMIT 1;"],
    ["SELECT 1 LIMIT 1 ; ;", "SELECT 1 LIMIT 1 ;"], ["SELECT ';' LIMIT 1", "SELECT ';' LIMIT 1"],
    ["select id from app.orders -- all", "select id from app.orders -- all"],
  ])("guard sends %j as %j", async (text, sent) => {
    api.guard = answer(400, { error: "sql must be the exact text Kai returned" });
    const { tenant, pool } = setup();
    expect(await tenant.guard(text)).toEqual(
      { status: "rejected", httpStatus: 400, message: "sql must be the exact text Kai returned" });
    expect(api.of("guard")[0].body.sql).toBe(sent);
    untouched(pool);
  });

  it.each(METHODS)("%s leaves a blank tenant id to the mint, byte for byte", async (method) => {
    for (const tenantId of ["\t", " ", "\t\n ", "\u00a0"]) {
      api.sent.length = 0;
      api.mint = answer(400, { error: "invalid tenant binding" }, { "X-Request-ID": "req-1" });
      const { client, pool } = setup();
      const tenant = client.tenant(tenantId);
      const error = await failure(method === "ask" ? tenant.ask("q") : tenant.guard(SQL));
      expect(error).toMatchObject({ status: 400, requestId: "req-1", message: "Minting a tenant token failed with HTTP status 400." });
      expect(api.sent.map(({ route, body }) => [route, body.tenantValue])).toEqual([["mint", tenantId]]);
      untouched(pool);
    }
  });

  it("refuses what is no statement and no question before any request", async () => {
    const { tenant } = setup();
    for (const text of ["", "  ", ";", " ; ", undefined, 7]) {
      expect(await failure(tenant.guard(text as string))).toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(await failure(tenant.ask(undefined as unknown as string))).toMatchObject({ code: "INVALID_REQUEST" });
    expect(api.sent).toEqual([]);
  });

  it.each(DIALECTS)("runs the SQL of the reply on %s and returns its rows", async (dialect) => {
    const sql = "SELECT id FROM app.orders WHERE org_id = 'from the reply' LIMIT 1000";
    api.ask = () => ({ body: completed(dialect, "ask", { result: { sql } }) });
    const { pool, call } = setup(dialect);
    pool.rows = [{ id: 7 }, { id: 8 }];
    expect(await call("ask")).toEqual({
      status: "completed", rows: [{ id: 7 }, { id: 8 }], rowCount: 2, rowCap: 1000, truncation: "none", truncated: false,
      sql, scopeSummary: summary(),
    });
    expect(pool.log.filter(entry => entry.startsWith("SELECT id"))).toEqual([sql]);
    expect(pool.calls).toEqual([dialect === "postgres" ? "connect" : "getConnection"]);
    expect(pool.log.at(-1)).toBe("release");
  });
});

// Every answer of the API that ends without a run, and one place that counts the pool.
describe("the mapping of", () => {
  const UNKNOWN = "The API sent a reply that this version of the SDK does not know";
  const abstained = (code: string) => ({ status: "abstained", code });
  interface Row { name: string; reply: Answer; result?: object; error?: object; type?: unknown; requests?: number }
  const id = { "X-Request-ID": "req-1" };

  const both: Row[] = [
    ...[
      ["row_bound_unproven", "Add a plain LIMIT of at most 1000 as the last clause of the statement."],
      ["tenant_scope_unproven", "Every tenant table in the statement needs the tenant column compared to this tenant's value as a literal."],
      ["join_fanout_unproven", "A join can repeat rows before an aggregate. Aggregate in a subquery first, then join."],
      ["reporting_contract_unproven", "The statement does not follow the source's reporting contract."],
      ["model_abstained", "Kai did not answer this question. kai unanswered lists such questions."],
      ["constructor", "Kaizen could not prove this statement for the tenant."],
    ].map(([code, hint]): Row => ({ name: `200 abstained ${code}`, reply: { body: abstained(code) }, result: { status: "abstained", code, hint } })),
    { name: "200 abstained with a code of another form", reply: { body: abstained("Not A Code") }, error: { code: "INVALID_RESPONSE" } },
    { name: "400", reply: { status: 400, body: { error: "sql_validation" }, headers: id },
      result: { status: "rejected", httpStatus: 400, message: "sql_validation", requestId: "req-1" } },
    { name: "400 with a code", reply: { status: 400, body: { error: "no", code: "clarification_token_invalid" } },
      result: { status: "rejected", httpStatus: 400, message: "no", code: "clarification_token_invalid" } },
    { name: "400 without a text", reply: { status: 400, body: null },
      result: { status: "rejected", httpStatus: 400, message: "The API refused the request." } },
    { name: "401 twice", reply: { status: 401, body: { error: "invalid tenant token" } }, type: KaizenAuthError,
      error: { status: 401, code: "AUTH_ERROR" }, requests: 2 },
    { name: "403 with a code", reply: { status: 403, body: { error: "no", code: "key_scope_insufficient" }, headers: id },
      error: { status: 403, code: undefined, data: { error: "no", code: "key_scope_insufficient" }, requestId: "req-1" } },
    { name: "404", reply: { status: 404, body: { error: "not found" } }, error: { status: 404, message: "not found" } },
    { name: "409 with another code", reply: { status: 409, body: { error: "no", code: "other" } }, error: { status: 409, data: { error: "no", code: "other" } } },
    { name: "422", reply: { status: 422, body: { error: "llm_failure" } }, error: { status: 422, message: "llm_failure" } },
    { name: "429", reply: { status: 429, body: { error: "slow down" }, headers: { "Retry-After": "60" } }, type: KaizenRateLimitError,
      error: { status: 429, retryAfter: 60, data: { error: "slow down" } } },
    { name: "429 with a code of another form", reply: { status: 429, body: { error: "slow down", code: "Rate Limit!", limit: 5 } }, type: KaizenRateLimitError,
      error: { status: 429, retryAfter: undefined, data: { error: "slow down", limit: 5 } } },
    ...["86401", "-1", "soon"].map((after): Row => ({
      name: `429 with Retry-After ${after}`, reply: { status: 429, body: {}, headers: { "Retry-After": after } }, type: KaizenRateLimitError,
      error: { status: 429, retryAfter: undefined },
    })),
    { name: "500", reply: { status: 500, body: {} }, error: { status: 500, message: "Request failed" } },
    { name: "503 without a code", reply: { status: 503, body: { error: "audit_unavailable" } }, error: { status: 503 } },
    { name: "503 with a code", reply: { status: 503, body: { error: "busy", code: "verify_overloaded" } }, error: { status: 503, data: { error: "busy", code: "verify_overloaded" } } },
    { name: "200 with a body that is no JSON", reply: { raw: "Accepted", headers: id },
      error: { status: 200, code: "INVALID_JSON", message: "Invalid JSON response", data: undefined, requestId: "req-1" } },
    { name: "200 without a body", reply: { raw: "" }, error: { code: "INVALID_RESPONSE", data: undefined } },
    { name: "200 with an unknown status", reply: { body: { status: "queued" } }, error: { code: "INVALID_RESPONSE", data: undefined } },
    { name: "200 with a body that is no reply", reply: { body: [] }, error: { code: "INVALID_RESPONSE", data: undefined } },
    { name: "a completed reply without a proof", reply: { body: { status: "completed", result: { sql: SQL } } }, error: { code: "INVALID_RESPONSE" } },
    { name: "a stored clarification", reply: { body: clarification({ kind: undefined, clarificationToken: "stored-token" }) },
      error: { code: "INVALID_RESPONSE" } },
  ];
  const rows: Record<Method, Row[]> = {
    ask: [
      ...both,
      { name: "200 rejected", reply: { body: { status: "rejected", result: { error: "cannot answer that" } } },
        result: { status: "rejected", httpStatus: 200, message: "cannot answer that" } },
      { name: "200 rejected with a code", reply: { body: { status: "rejected", code: "prompt_rejected", result: { error: "no" } } },
        result: { status: "rejected", httpStatus: 200, code: "prompt_rejected", message: "no" } },
      { name: "200 rejected with a code of another form", reply: { body: { status: "rejected", code: "Not A Code", result: { error: "no" } } },
        result: { status: "rejected", httpStatus: 200, message: "no" } },
      { name: "200 needs_clarification that nobody asked for", reply: { body: clarification() },
        error: { code: "INVALID_RESPONSE", message: UNKNOWN, data: undefined } },
      { name: "409 clarification_stale without a clarification", reply: { status: 409, body: { error: "out of date", code: "clarification_stale" } },
        error: { status: 409, code: undefined, message: "out of date", data: { error: "out of date", code: "clarification_stale" } } },
      { name: "403 verify_not_enabled", reply: { status: 403, body: { code: "verify_not_enabled" } }, error: { status: 403, code: undefined } },
    ],
    guard: [
      ...both,
      { name: "200 rejected", reply: { body: { status: "rejected", result: { error: "no" } } }, error: { code: "INVALID_RESPONSE" } },
      { name: "200 needs_clarification", reply: { body: clarification() }, error: { code: "INVALID_RESPONSE", message: UNKNOWN } },
      { name: "200 needs_clarification without a token", reply: { body: clarification({ clarificationToken: "" }) },
        error: { code: "INVALID_RESPONSE", message: UNKNOWN } },
      { name: "409 clarification_stale", reply: { status: 409, body: { code: "clarification_stale" } }, error: { status: 409 } },
      ...["sql is too large or too deeply nested to verify", "sql must be the exact text Kai returned", "source dialect mismatch",
        "invalid verification request"].map((text): Row =>
        ({ name: `400 ${text}`, reply: { status: 400, body: { error: text } }, result: { status: "rejected", httpStatus: 400, message: text } })),
      { name: "403 verify_not_enabled", reply: { status: 403, body: { error: "off", code: "verify_not_enabled" } },
        error: { status: 403, code: "VERIFY_NOT_ENABLED", message: "SQL verification is not enabled on this API." } },
      { name: "429 verify_daily_limit", reply: { status: 429, body: { code: "verify_daily_limit" }, headers: { "Retry-After": "86400" } },
        type: KaizenRateLimitError, error: { retryAfter: 86_400, data: { code: "verify_daily_limit" } } },
      ...["verify_unavailable", "verify_timeout"].map((code): Row =>
        ({ name: `503 ${code}`, reply: { status: 503, body: { code } }, error: { status: 503, data: { code } } })),
    ],
  };

  describe.each(METHODS)("%s:", (method) => {
    it.each(rows[method])("$name", async ({ reply, result, error, type, requests = 1 }) => {
      api[method] = () => reply;
      const { pool, call } = setup();
      if (result) {
        expect(await call(method)).toEqual(result);
      } else {
        const caught = await failure(call(method));
        expect(caught).toBeInstanceOf(type ?? KaizenError);
        for (const [name, value] of Object.entries(error as object)) expect(caught[name], name).toEqual(value);
      }
      expect(api.of(method)).toHaveLength(requests);
      expect(api.of("mint")).toHaveLength(requests);
      untouched(pool);
    });

    // 0 is a redirect that fetch hides.
    it.each([0, 201, 202, 203, 204, 206, 299, 302, 304, 307])("an HTTP %i, whatever its body says", async (status) => {
      const good = completed("postgres", method);
      const bodies: Answer[] = [
        { body: good }, { body: abstained("model_abstained") }, { body: { status: "rejected", result: { error: "no" } } },
        { raw: "Accepted" }, { raw: "" }, { raw: "{" },
      ];
      for (const reply of bodies) {
        api[method] = () => ({ status, ...reply });
        const { pool, call } = setup();
        const error = await failure(call(method));
        expect(error).toMatchObject({ code: "INVALID_RESPONSE", message: UNKNOWN });
        for (const name of ["status", "data", "requestId"]) expect(error[name]).toBeUndefined();
        expect(api.of(method).length).toBeGreaterThan(0);
        untouched(pool);
      }
      api[method] = () => ({ status: 200, body: good }); // the same reply under a 200 runs
      const { pool, call } = setup();
      expect(await call(method)).toMatchObject({ status: "completed" });
      expect(pool.calls).toEqual(["connect"]);
    });

    it.each([0, 201, 202, 204, 302, 307])("a mint that answers HTTP %i, whatever its body says", async (status) => {
      const bodies: Answer[] = [{ body: mintReply("kzt_v1.token-1") }, { raw: "Accepted" }, { raw: "" }];
      const { pool, call } = setup();
      for (const [n, reply] of bodies.entries()) { // nothing was stored
        api.mint = () => ({ status, ...reply });
        expect(await failure(call(method))).toMatchObject({ code: "INVALID_RESPONSE", message: UNKNOWN, status: undefined });
        expect(api.of("mint")).toHaveLength(n + 1);
      }
      expect(api.of(method)).toEqual([]);
      untouched(pool);
    });

    it("a network error and a timeout", async () => {
      for (const [thrown, code] of [[new TypeError("fetch failed"), "NETWORK"], [new KaizenError("late", undefined, "TIMEOUT"), "TIMEOUT"]]) {
        api[method] = () => { throw thrown; };
        const { pool, call } = setup();
        expect(await failure(call(method))).toMatchObject({ code, status: undefined });
        untouched(pool);
      }
    });

    const TEXT = "invalid tenant binding for org zzz-other-tenant-text";
    const mints: [string, Answer, object][] = [
      ...[400, 401, 403, 404, 409, 422, 429, 500, 503, 599, 600, 999].flatMap((status): [string, Answer, object][] => {
        const safe = {
          status: status < 600 ? status : undefined, message: `Minting a tenant token failed with HTTP status ${status}.`, requestId: "req-1",
          code: status === 401 ? "AUTH_ERROR" : status === 429 ? "RATE_LIMIT" : undefined, retryAfter: status === 429 ? 5 : undefined,
        };
        const headers = { ...id, "Retry-After": "5" };
        const body = { error: TEXT, message: TEXT, detail: { text: TEXT }, [TEXT]: TEXT };
        return [
          [`${status}`, { status, body, headers }, { ...safe, data: undefined }],
          [`${status} with a code`, { status, body: { ...body, code: "key_scope_insufficient" }, headers }, { ...safe, data: { code: "key_scope_insufficient" } }],
          [`${status} with a text as its code`, { status, body: { ...body, code: TEXT }, headers }, { ...safe, data: undefined }],
        ];
      }),
      ["429 with a Retry-After above a day", { status: 429, body: {}, headers: { "Retry-After": "86401" } }, { status: 429, retryAfter: undefined }],
      ["a body that is no JSON", { raw: "Accepted", headers: id }, { status: 200, code: "INVALID_JSON", message: "Invalid JSON response", data: undefined }],
      ["another source", { body: mintReply("kzt_v1.token-1", { sourceId: "other" }) }, { code: "INVALID_RESPONSE", message: "The mint reply does not match this request: source" }],
      ["another mode", { body: mintReply("kzt_v1.token-1", { mode: "schema_per_tenant" }) }, { code: "INVALID_RESPONSE", message: "The mint reply does not match this request: policy mode" }],
      ["no date", { body: mintReply("kzt_v1.token-1", { expiresAt: "soon" }) }, { code: "INVALID_RESPONSE", message: "The mint reply does not match this request: expiry" }],
      ["a token that breaks a header", { body: mintReply("kzt_v1.token\n1") }, { code: "INVALID_RESPONSE", message: "The mint reply does not match this request: token" }],
      ["no policy revision", { body: mintReply("kzt_v1.token-1", { policyRevision: 0 }) }, { code: "INVALID_RESPONSE" }],
    ];
    it.each(mints)("a mint that answers %s", async (_, reply, error) => {
      api.mint = () => reply;
      const { pool, call } = setup();
      for (let n = 0; n < 2; n++) { // nothing was stored
        const caught = await failure(call(method));
        for (const [name, value] of Object.entries(error)) expect(caught[name], name).toEqual(value);
        expect(inspect(caught, { depth: null, showHidden: true })).not.toContain("zzz-other-tenant-text");
      }
      expect(api.of("mint")).toHaveLength(2);
      expect(api.of(method)).toEqual([]);
      untouched(pool);
    });
  });

  it("a mint reply whose source differs only in letter case", async () => {
    api.mint = () => ({ body: mintReply("kzt_v1.token-1", { sourceId: SOURCE.toUpperCase() }) });
    expect(await setup().call("ask")).toMatchObject({ status: "completed" });
  });
});

describe("tokens", () => {
  it("a hundred questions of one tenant cause one mint", async () => {
    const { call } = setup();
    await Promise.all(Array.from({ length: 100 }, () => call("ask")));
    expect(api.of("mint")).toHaveLength(1);
    expect(api.of("ask")).toHaveLength(100);
  });

  it("never mixes two tenants, in any order of the replies", async () => {
    let seed = 1;
    const random = () => { seed = (seed * 48_271) % 2_147_483_647; return seed / 2_147_483_647; };
    const { client } = setup("postgres", { tokenTtlSeconds: 60 });
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    const held: (() => void)[] = [];
    api.mint = ({ body }, count) => new Promise((resolve) => {
      held.push(() => resolve({ body: mintReply(`kzt_v1.${body.tenantValue}.${count}`) }));
    });
    for (let run = 0; run < 1000; run++) {
      now += 60_000; // every run mints again
      const calls = ["A", "B", "a"].map(tenant => client.tenant(tenant).ask(tenant));
      await settle();
      while (held.length > 0) held.splice(Math.floor(random() * held.length), 1)[0]();
      await Promise.all(calls);
    }
    expect(api.of("mint")).toHaveLength(3000);
    expect(api.of("ask")).toHaveLength(3000);
    for (const { bearer, body } of api.of("ask")) expect(bearer.split(".")[1]).toBe(body.prompt);
  }, 60_000);

  it.each(METHODS)("a 401 on %s mints once more and retries once", async (method) => {
    const good = api[method];
    api[method] = (sent, count) => count === 1 ? { status: 401, body: { error: "invalid tenant token" } } : good(sent, count);
    const { call, pool } = setup();
    expect(await call(method)).toMatchObject({ status: "completed" });
    expect(api.of(method).map(sent => sent.bearer)).toEqual(["kzt_v1.token-1", "kzt_v1.token-2"]);
    expect(pool.calls).toEqual(["connect"]);
    await call(method);
    expect(api.of("mint")).toHaveLength(2);
  });

  it.each(METHODS)("a second 401 on %s drops the second token too, and is not retried", async (method) => {
    const good = api[method];
    api[method] = answer(401, { error: "invalid tenant token" });
    const { call, pool } = setup();
    expect(await failure(call(method))).toBeInstanceOf(KaizenAuthError);
    expect(api.of(method).map(sent => sent.bearer)).toEqual(["kzt_v1.token-1", "kzt_v1.token-2"]);
    untouched(pool);
    api[method] = good;
    expect(await call(method)).toMatchObject({ status: "completed" });
    expect(api.of(method).map(sent => sent.bearer)).toEqual(["kzt_v1.token-1", "kzt_v1.token-2", "kzt_v1.token-3"]);
  });

  const SHORT = { clarification: { clarificationToken: "tok7abc" } };
  const unreadable = () => ({ status: 401, raw: new ReadableStream({ pull(controller) { controller.error(new TypeError("terminated")); } }) });
  it.each(METHODS.flatMap(method => ([
    ["the first 401 with a clarification token that ends the call", [answer(401, SHORT)], "INVALID_RESPONSE"],
    ["the second 401 with one", [answer(401, {}), answer(401, SHORT)], "INVALID_RESPONSE"],
    ["the first 401 with a body that cannot be read", [unreadable], "NETWORK"],
    ["the second 401 with one that cannot", [answer(401, {}), unreadable], "NETWORK"],
  ] as const).map(([name, replies, code]) => ({ method, name, replies, code }))))(
    "$method sends no token again after $name", async ({ method, replies, code }) => {
      const good = api[method];
      api[method] = (sent, count) => replies[count - 1]?.() ?? good(sent, count);
      const { call, pool } = setup();
      const error = await failure(call(method));
      expect(error).toMatchObject({ code, status: undefined, data: undefined, requestId: undefined });
      if (code === "INVALID_RESPONSE") expect(error.message).toBe("The clarification reply does not match this request: token");
      untouched(pool);
      expect(await call(method)).toMatchObject({ status: "completed" });
      const tokens = Array.from({ length: replies.length + 1 }, (_, n) => `kzt_v1.token-${n + 1}`);
      expect(api.of(method).map(sent => sent.bearer)).toEqual(tokens);
      expect(api.of("mint")).toHaveLength(tokens.length);
    });

  // The clock moves after the cache gave the token and before the request is sent.
  it.each(METHODS.flatMap(method => (["a new", "a stored"] as const).map(origin => [method, origin] as const)))(
    "%s does not send %s token that reached the dead zone on its way out", async (method, origin) => {
      let now = 0;
      vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
      const { call, pool } = setup();
      if (origin === "a stored") await call(method);
      const [sent, runs] = [api.of(method).length, pool.calls.length];
      let at = 289_000; // ten seconds are left
      const name = method === "ask" ? "queryInteractive" : "verifyTenantSql";
      const real = AkumaClient.prototype[name] as (this: AkumaClient, request: unknown) => Promise<AkumaInteractiveQueryResponse>;
      vi.spyOn(AkumaClient.prototype, name).mockImplementation(function (this: AkumaClient, request: unknown) {
        now = at;
        return real.call(this, request);
      });
      expect(await failure(call(method))).toMatchObject({ code: "TOKEN_LIFETIME", status: undefined });
      expect(api.of(method)).toHaveLength(sent);
      expect(pool.calls).toHaveLength(runs);
      now = 0;
      at = 288_999; // a millisecond more is enough
      expect(await call(method)).toMatchObject({ status: "completed" });
      expect(api.of(method)).toHaveLength(sent + 1);
      expect(api.of("mint")).toHaveLength(1);
    });

  it.each([-1, 1])("neither the wall clock nor the expiry of a mint reply decides anything (%i day)", async (days) => {
    const day = 86_400_000;
    const start = Date.parse("2026-06-01T00:00:00Z");
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    const wall = vi.spyOn(Date, "now").mockReturnValue(start);
    api.mint = (_, count) => ({ body: mintReply(`kzt_v1.token-${count}`, { expiresAt: new Date(start + days * day).toISOString() }) });
    const { call } = setup();
    // At each time of the monotonic clock: how many mints there have been. The wall clock jumps before every call.
    for (const [at, mints] of [[0, 1], [1, 1], [238_999, 1], [239_000, 2], [477_999, 2], [478_000, 3]]) {
      now = at;
      for (const jump of [day, -day, 0]) {
        wall.mockReturnValue(start + jump);
        expect(await call("ask")).toMatchObject({ status: "completed" });
        expect(api.of("mint"), `${at} ms, wall clock ${jump}`).toHaveLength(mints);
        expect(api.of("ask").at(-1)?.bearer).toBe(`kzt_v1.token-${mints}`);
      }
    }
  });

  // The configuration, and by hand what follows from it: the lifetime in the request, the
  // start of the refresh and of the dead zone in milliseconds, and the number of tokens.
  const configured: [string, KaizenConfig, number, number, number, number][] = [
    ["the default", {}, 300, 239_000, 289_000, 1000],
    ["the shortest lifetime", { tokenTtlSeconds: 60, tokenCacheSize: 2 }, 60, 29_000, 49_000, 2],
    ["the longest lifetime", { tokenTtlSeconds: 3600, tokenCacheSize: 1500 }, 3600, 2_879_000, 3_589_000, 1500],
  ];
  describe.each(configured)("of a client with %s", (_, config, ttlSeconds, refresh, dead, size) => {
    it.each(METHODS)("live as long as the mint for %s asks for", async (method) => {
      let now = 0;
      vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
      const { call } = setup("postgres", config);
      const mint = api.mint;
      const bearer = async () => { await call(method); return api.of(method).at(-1)?.bearer; };
      expect(await bearer()).toBe("kzt_v1.token-1");
      expect(api.of("mint")[0].body.ttlSeconds).toBe(ttlSeconds);
      now = refresh - 1;
      expect(await bearer()).toBe("kzt_v1.token-1");
      expect(api.of("mint")).toHaveLength(1);
      api.mint = answer(503, {});
      for (const [n, at] of [refresh, dead - 1].entries()) { // it asks for another one, and goes on with the old one
        now = at;
        expect(await bearer()).toBe("kzt_v1.token-1");
        expect(api.of("mint")).toHaveLength(2 + n);
      }
      now = dead;
      expect(await failure(call(method))).toMatchObject({ status: 503 });
      api.mint = mint;
      expect(await bearer()).toBe("kzt_v1.token-5");
      expect(api.of("mint").map(sent => sent.body.ttlSeconds)).toEqual(Array(5).fill(ttlSeconds));
    });

    it("are as many as it was told to keep, the most recently used", async () => {
      const { client } = setup("postgres", config);
      const minted = async (...tenants: number[]) => {
        const before = api.of("mint").length;
        for (const tenant of tenants) await client.tenant(`t${tenant}`).ask("q");
        return api.of("mint").slice(before).map(sent => sent.body.tenantValue);
      };
      const all = Array.from({ length: size }, (_, n) => n);
      expect(await minted(...all)).toHaveLength(size);
      expect(await minted(...all)).toEqual([]); // all of them fit
      expect(await minted(0, size)).toEqual([`t${size}`]); // now t1 is the oldest, and has to go
      expect(await minted(...all.slice(2), 0, size)).toEqual([]);
      expect(await minted(1)).toEqual(["t1"]);
    });
  });

  it("a late 401 leaves a newer token alone and retries with it", async () => {
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    const { call } = setup();
    const late = deferred<Answer>();
    const good = api.ask;
    api.ask = (sent, count) => count === 1 ? late.promise : good(sent, count);
    const first = call("ask");
    await settle();
    now = 240_000;
    await call("ask");
    late.resolve({ status: 401, body: {} });
    expect(await first).toMatchObject({ status: "completed" });
    expect(api.of("ask").map(sent => sent.bearer)).toEqual(["kzt_v1.token-1", "kzt_v1.token-2", "kzt_v1.token-2"]);
    expect(api.of("mint")).toHaveLength(2);
  });

  it("an evicted token is not the fallback when the next mint fails", async () => {
    api.ask = answer(401, {});
    const mint = api.mint;
    api.mint = (sent, count) => count === 1 ? mint(sent, count) : { status: 503, body: {} };
    expect(await failure(setup().call("ask"))).toMatchObject({ status: 503 });
  });

  it("a short outage of the mint route costs no question", async () => {
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    const { call } = setup();
    await call("ask");
    api.mint = answer(503, {});
    now = 240_000;
    expect(await call("ask")).toMatchObject({ status: "completed" });
    now = 289_000;
    expect(await failure(call("ask"))).toMatchObject({ status: 503 });
  });

  // The body of a mint reply: whole, broken off in the middle, or never finished.
  const TEXT = "half of a text about zzz-other-tenant-text";
  const CUTS = ["whole", "interrupted", "timed out"] as const;
  const cut = (how: (typeof CUTS)[number], status: number) => ({ signal }: Sent): Answer => ({
    status, headers: { "X-Request-ID": "req-1", "Retry-After": "5" },
    raw: how === "whole" ? JSON.stringify({ error: TEXT }) : new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"token":"kzt_v1.a.b","error":"${TEXT}`));
        signal.addEventListener("abort", () => controller.error(new DOMException(TEXT, "AbortError")));
      },
      pull(controller) { if (how === "interrupted") controller.error(new TypeError(TEXT)); },
    }),
  });
  const refusal = (status: number) => ({
    status: status < 600 ? status : undefined, message: `Minting a tenant token failed with HTTP status ${status}.`, requestId: "req-1", data: undefined,
    code: status === 401 ? "AUTH_ERROR" : status === 429 ? "RATE_LIMIT" : undefined, retryAfter: status === 429 ? 5 : undefined,
  });
  const expectRefusal = (error: unknown, status: number) => {
    for (const [name, value] of Object.entries(refusal(status))) expect((error as Record<string, unknown>)[name], name).toEqual(value);
    expect(inspect(error, { depth: null, showHidden: true })).not.toMatch(/zzz-other|kzt_v1/);
  };

  describe.each(METHODS.flatMap(method => CUTS.map(how => ({ method, how }))))("five calls of $method wait for a refresh whose body is $how:", ({ method, how }) => {
    /** What the five calls end with. One call before them has stored token 1. */
    async function refreshed(status: number) {
      vi.useFakeTimers();
      onTestFinished(() => { vi.useRealTimers(); });
      let now = 0;
      vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
      const { call, pool } = setup();
      await call(method);
      pool.calls.length = pool.log.length = 0;
      now = 240_000;
      api.mint = cut(how, status);
      const calls = Promise.all(Array.from({ length: 5 }, () => call(method).catch((error: unknown) => error)));
      if (how === "timed out") {
        await vi.advanceTimersByTimeAsync(29_999);
        expect(api.of(method)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
      }
      const results = await calls;
      expect(api.of("mint")).toHaveLength(2);
      return { results, pool, bearers: api.of(method).slice(1).map(({ bearer }) => bearer) };
    }

    it.each([400, 401, 403, 404, 409, 422, 499, 600, 999])("a %i sends no old token and takes no connection", async (status) => {
      const { results, pool, bearers } = await refreshed(status);
      for (const error of results) expectRefusal(error, status);
      expect(bearers).toEqual([]);
      untouched(pool);
    });

    // A 200 without its body refuses nothing, so it is the ordinary broken connection.
    it.each([429, 500, 503, 599, ...(how === "whole" ? [] : [200])])("a %i lets all of them use the old token", async (status) => {
      const { results, pool, bearers } = await refreshed(status);
      for (const result of results) expect(result).toMatchObject({ status: "completed" });
      expect(bearers).toEqual(Array(5).fill("kzt_v1.token-1"));
      expect(pool.calls).toEqual(Array(5).fill("connect"));
    });
  });

  it.each(METHODS)("the first mint of %s says with which status it was refused, also without a body", async (method) => {
    for (const status of [400, 401, 403, 404, 429, 500, 503, 600]) {
      for (const how of ["whole", "interrupted"] as const) {
        api.mint = cut(how, status);
        const { call, pool } = setup();
        expectRefusal(await failure(call(method)), status);
        untouched(pool);
      }
    }
    expect(api.of(method)).toEqual([]);
  });
});

describe("clarifications", () => {
  const ask = async (tenant: ReturnType<typeof setup>["tenant"]) =>
    await tenant.ask("Orders this week?", { clarifications: "stateless" }) as KaiNeedsClarification;

  it("returns the question and answers it with the original request", async () => {
    const { tenant, pool } = setup();
    api.ask = () => ({ body: clarification() });
    const asked = await ask(tenant);
    expect(asked).toEqual({
      status: "needs_clarification", question: "Which date?", expiresAt: "2027-01-01T00:00:00.000Z",
      options: [{ id: "o1", label: "Created" }, { id: "o2", label: "Paid" }], answer: expect.any(Function),
    });
    untouched(pool);
    api.ask = () => ({ body: completed("postgres", "ask") });
    expect(await asked.answer("o2")).toMatchObject({ status: "completed" });
    expect(api.of("ask").map(sent => sent.body)).toEqual([
      { dialect: "postgres", mode: "sql-only", prompt: "Orders this week?", clarifications: "stateless" },
      { dialect: "postgres", mode: "sql-only", prompt: "Orders this week?", clarificationReply: { token: "kzc_v1.payload.signature", optionId: "o2" } },
    ]);
    expect(await failure(asked.answer("o3"))).toMatchObject({ code: "INVALID_REQUEST" });
    expect(api.of("ask")).toHaveLength(2);
  });

  it("answers under a refreshed token, and reports a stale clarification", async () => {
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    const { tenant } = setup();
    api.ask = () => ({ body: clarification() });
    const asked = await ask(tenant);
    now = 240_000;
    api.ask = answer(409, { error: "This clarification is out of date. Ask the question again.", code: "clarification_stale" });
    expect(await asked.answer("o1")).toEqual({
      status: "rejected", httpStatus: 409, code: "clarification_stale", message: "This clarification is out of date. Ask the question again.",
    });
    expect(api.of("ask").map(sent => sent.bearer)).toEqual(["kzt_v1.token-1", "kzt_v1.token-2"]);
  });

  it("answer() accepts no second clarification", async () => {
    const { tenant, pool } = setup();
    api.ask = () => ({ body: clarification() });
    const asked = await ask(tenant);
    expect(await failure(asked.answer("o1"))).toMatchObject(
      { code: "INVALID_RESPONSE", message: "The API sent a reply that this version of the SDK does not know" });
    expect(api.of("ask")).toHaveLength(2);
    untouched(pool);
  });

  it.each([0, 201, 202, 204, 302, 307])("answer() refuses an HTTP %i, whatever its body says", async (status) => {
    const { tenant, pool } = setup();
    api.ask = () => ({ body: clarification() });
    const asked = await ask(tenant);
    for (const reply of [{ body: completed("postgres", "ask") }, { raw: "Accepted" }, { raw: "" }] as Answer[]) {
      api.ask = () => ({ status, ...reply });
      expect(await failure(asked.answer("o1"))).toMatchObject(
        { code: "INVALID_RESPONSE", message: "The API sent a reply that this version of the SDK does not know", status: undefined });
    }
    untouched(pool);
  });

  it("only answer() reads clarification_stale as a rejection", async () => {
    const { tenant, pool } = setup();
    api.ask = answer(409, { error: "out of date", code: "clarification_stale" });
    for (const options of [undefined, { clarifications: "stateless" }] as const) {
      expect(await failure(tenant.ask("q", options))).toMatchObject({ status: 409, data: { code: "clarification_stale" } });
    }
    api.ask = () => ({ body: clarification() });
    const asked = await ask(tenant);
    api.ask = answer(409, { error: "no", code: "other" });
    expect(await failure(asked.answer("o1"))).toMatchObject({ status: 409, data: { code: "other" } });
    untouched(pool);
  });

  it("needs the caller's member and the API's switch", async () => {
    const { tenant } = setup();
    await tenant.ask("q");
    expect(api.of("ask")[0].body).not.toHaveProperty("clarifications");
    api.ask = answer(400, { error: "clarifications are not enabled" });
    expect(await tenant.ask("q", { clarifications: "stateless" })).toMatchObject({ status: "rejected", httpStatus: 400 });
  });

  const second = { id: "o2", label: "Paid", ref: { kind: "table", table: "app.orders" } };
  it.each<[string, Record<string, unknown>]>([
    ["kind", { kind: "other", clarificationToken: "stored-token" }], ["kind", { kind: undefined, clarificationToken: "stored-token" }],
    ...["", "        ", undefined, null, 7].map((clarificationToken): [string, Record<string, unknown>] => ["token", { clarificationToken }]),
    ...["", " ", undefined, null, 7].map((id): [string, Record<string, unknown>] => ["option id", { options: [{ ...second, id }, second] }]),
    ["option id", { options: [second, null] }],
    ...["later", "", undefined, null, 7].map((expiresAt): [string, Record<string, unknown>] => ["expiry", { expiresAt }]),
  ])("refuses one with a wrong %s: %j", async (term, more) => {
    api.ask = () => ({ body: clarification(more) });
    const { tenant, pool } = setup();
    const error = await failure(ask(tenant));
    expect(error).toMatchObject({ code: "INVALID_RESPONSE", message: `The clarification reply does not match this request: ${term}` });
    expect(error.data).toBeUndefined();
    untouched(pool);
  });

  it("refuses a reply without a clarification", async () => {
    api.ask = () => ({ body: { status: "needs_clarification" } });
    expect((await failure(ask(setup().tenant))).message).toBe("The clarification reply does not match this request: kind");
  });
});

describe("the proof", () => {
  it("has the constants of the generic client", () => {
    expect(HANDLE_ROW_CAP).toBe(DEFAULT_ROW_CAP);
    expect(HANDLE_MAX_OFFSET).toBe(9_999_999_999);
  });

  interface Case { name: string; method: Method; dialect?: KaiDialect; more: Record<string, unknown>; term?: string }
  const each = (name: string, more: (method: Method) => Record<string, unknown>, term?: string, dialect?: KaiDialect): Case[] =>
    METHODS.map(method => ({ name: `${method}: ${name}`, method, dialect, more: more(method), term }));
  const only = (method: Method) => (name: string, more: Record<string, unknown>, term?: string, dialect?: KaiDialect): Case =>
    ({ name: `${method}: ${name}`, method, dialect, more, term });
  const rowBound = (method: Method, more: Record<string, unknown>) => ({ rowBound: bound(method, more) });
  const reporting = (checker: string, timezone: string) => ({
    verified: true, checker, timezone, rules: { requiredFilters: 0, enumColumns: 0, unitColumns: 0, measures: [] },
  });

  const parser: Case[] = [
    ...each("cap 0", m => rowBound(m, { cap: 0 })), ...each("sqlLimit 0", m => rowBound(m, { sqlLimit: 0 })),
    ...each("an unknown source", m => rowBound(m, { source: "other" })),
    ...each("a re-bound of a query", m => rowBound(m, { source: "query", rebound: true })),
    ...each("cap 1001 without a probe request", m => rowBound(m, { cap: 1001 })),
    ...each("a probe with a wrong sqlLimit", m => ({
      ...rowBound(m, { probe: true, probeRequested: true, sqlLimit: 1000 }), tenantScope: scope("postgres", { checker: "sql_parser_pg+row_probe" }),
    })),
    ...each("a probe checker without a probe", () => ({ tenantScope: scope("postgres", { checker: "sql_parser_pg+row_probe" }) })),
    ...each("an unknown mode", () => ({ tenantScope: scope("postgres", { mode: "other" }) })),
    ...each("an armed setting under column_ast", () => ({ tenantScope: scope("postgres", { rlsArmed: true }) })),
    ...each("an armed setting without a transaction", () => ({ tenantScope: scope("postgres", { mode: "column_ast_and_rls", rlsArmed: true }) })),
    ...each("a negative offset", m => rowBound(m, { offset: -1 })), ...each("half an offset", m => rowBound(m, { offset: 1.5 })),
    ...each("a code", () => ({ code: "x" })), ...each("an error", () => ({ result: { sql: SQL, error: "boom" } })),
  ];
  const guard = only("guard");
  const verify: Case[] = [
    guard("another text", { result: { sql: `${SQL} ` } }),
    guard("source query", rowBound("guard", { source: "query" })), guard("source injected", rowBound("guard", { source: "injected" })),
    guard("a re-bound", rowBound("guard", { source: "injected", rebound: true })),
    guard("a checker of the other family", { tenantScope: scope("mysql") }),
    guard("a server transaction", { tenantScope: scope("postgres", { checker: "sql_parser_pg+db_txn" }) }),
    guard("an armed setting", { tenantScope: scope("postgres", { mode: "column_ast_and_rls", rlsArmed: true, checker: "sql_parser_pg+db_txn" }) }),
    guard("a time zone", { tenantScope: scope("postgres", { checker: "sql_parser_pg+session_tz" }), reporting: reporting("reporting_ast_pg", "America/Chicago") }),
    guard("cap 999", rowBound("guard", { cap: 999, sqlLimit: 999 })),
    guard("a probe request", rowBound("guard", { probeRequested: true })),
    guard("a row probe", {
      ...rowBound("guard", { probe: true, probeRequested: true, sqlLimit: 1001 }), tenantScope: scope("postgres", { checker: "sql_parser_pg+row_probe" }),
    }),
    guard("no row bound", { rowBound: undefined }), guard("no scope summary", { scopeSummary: undefined }),
  ];
  const ask = only("ask");
  const proof: Case[] = [
    ...each("a policy with a schema per tenant", () => ({ tenantScope: scope("postgres", { mode: "schema_per_tenant" }) }), "policy mode"),
    ...each("no table", () => ({ tenantScope: scope("postgres", { scopedTables: 0 }) }), "policy mode"),
    ...each("an error of one space", () => ({ result: { sql: SQL, error: " " } }), "error member"),
    ...each("an offset of eleven digits", m => rowBound(m, { source: m === "ask" ? "query" : "saved", offset: 10_000_000_000 }), "row bound"),
    ...each("two statements", () => ({ result: { sql: "SELECT 1; SELECT 2" } }), "sql").filter(({ method }) => method === "ask"),
    ask("an injected limit next to an offset of eleven digits", rowBound("ask", { offset: 10_000_000_000 }), "row bound"),
    ...(["mysql", "mariadb"] as const).flatMap(dialect => [0, 1].map(offset =>
      ask(`an injected limit next to offset ${offset} on ${dialect}`, rowBound("ask", { offset }), "row bound", dialect))),
    ask("an armed setting", { tenantScope: scope("postgres", { mode: "column_ast_and_rls", rlsArmed: true, checker: "sql_parser_pg+db_txn" }) }, "policy mode"),
    ask("a server transaction", { tenantScope: scope("postgres", { checker: "sql_parser_pg+db_txn" }) }, "checker"),
    ask("a row probe", {
      ...rowBound("ask", { probe: true, probeRequested: true, sqlLimit: 1001 }), tenantScope: scope("postgres", { checker: "sql_parser_pg+row_probe" }),
    }, "checker"),
    ask("a probe request", rowBound("ask", { probeRequested: true }), "row bound"),
    ask("a time zone", { tenantScope: scope("postgres", { checker: "sql_parser_pg+session_tz" }), reporting: reporting("reporting_ast_pg", "America/Chicago") }, "time zone"),
    ask("a checker of MySQL", { tenantScope: scope("mysql") }, "checker"),
    ask("a checker of PostgreSQL", { tenantScope: scope("postgres") }, "checker", "mysql"),
    ask("source saved", rowBound("ask", { source: "saved" }), "row bound"),
    ask("an injected limit of 999", rowBound("ask", { sqlLimit: 999 }), "row bound"),
    ask("an injected limit of 1", rowBound("ask", { sqlLimit: 1 }), "row bound"),
    ask("a re-bound", rowBound("ask", { rebound: true }), "row bound"),
    ask("cap 999", rowBound("ask", { cap: 999, sqlLimit: 999 }), "row bound"),
    ask("no row bound", { rowBound: undefined }, "row bound"),
    ask("no receipt", { tenantScope: undefined, rowBound: undefined, scopeSummary: undefined }, "policy mode"),
    ask("no scope summary", { scopeSummary: undefined }, "scope summary"),
    ask("SQL with a space at the end", { result: { sql: `${SQL} ` } }, "sql"),
    ask("no SQL", { result: { sql: "" } }, "sql"),
  ];

  async function refused({ method, dialect = "postgres", more }: Case) {
    const spy = vi.spyOn(tenantInternals, "requireProof");
    const reply = completed(dialect, method, more);
    api[method] = () => ({ body: reply });
    const { pool, call } = setup(dialect);
    const error = await failure(call(method));
    expect(error).toMatchObject({ code: "INVALID_RESPONSE", data: undefined, status: undefined });
    expect(api.of(method)).toHaveLength(1);
    untouched(pool);
    return { error, spy };
  }

  it.each(parser)("the parser refuses $name", async (row) => {
    const { spy } = await refused(row);
    expect(spy).not.toHaveBeenCalled();
    const { method, dialect = "postgres" } = row;
    expect(await failure(generic(method, dialect))).toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it.each(verify)("verifyTenantSql refuses $name", async (row) => {
    const { error, spy } = await refused(row);
    expect(spy).not.toHaveBeenCalled();
    expect(error.message).toBe("completed verification does not match the request");
  });

  /** The same request through the generic client, without the handle. */
  function generic(method: Method, dialect: KaiDialect): Promise<AkumaInteractiveQueryResponse> {
    const akuma = new AkumaClient(new HttpClient({ baseUrl: "https://api.example.com", apiKey: "k" }));
    const wire = dialect === "postgres" ? "postgres" : "mysql";
    return method === "ask" ? akuma.queryInteractive({ dialect: wire, mode: "sql-only", prompt: "q" })
      : akuma.verifyTenantSql({ sql: SQL, dialect: wire });
  }

  it.each(proof)("requireProof alone refuses $name", async (row) => {
    const { method, dialect = "postgres", more, term } = row;
    api[method] = () => ({ body: completed(dialect, method, more) });
    expect(await generic(method, dialect)).toMatchObject({ status: "completed" });
    api.sent.length = 0;
    const { error, spy } = await refused(row);
    expect(error.message).toBe(`The completed reply does not match this request: ${term}`);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.results[0].type).toBe("throw");
  });

  it("requireProof holds the row bound of guard by itself", () => {
    const terms: ProofTerms = { dialect: "postgres", sql: SQL, secrets: new Secrets(KEY) };
    const check = (more: Record<string, unknown>) => () =>
      tenantInternals.requireProof(completed("postgres", "guard", rowBound("guard", more)) as unknown as AkumaInteractiveQueryResponse, terms);
    for (const more of [{ source: "query" }, { source: "injected" }, { cap: 999, sqlLimit: 999 }]) {
      expect(check(more)).toThrow("The completed reply does not match this request: row bound");
    }
    expect(check({})).not.toThrow();
  });

  const accepted: Case[] = [
    ...DIALECTS.flatMap(dialect => [
      ...[1, 1000].map(sqlLimit => guard(`sqlLimit ${sqlLimit} on ${dialect}`, rowBound("guard", { sqlLimit }), undefined, dialect)),
      ...[1, 1000].map(sqlLimit => ask(`its own limit of ${sqlLimit} on ${dialect}`, rowBound("ask", { source: "query", sqlLimit }), undefined, dialect)),
      ask(`an injected limit on ${dialect}`, {}, undefined, dialect),
      ...[0, 5, 9_999_999_999].flatMap(offset => [
        guard(`offset ${offset} on ${dialect}`, rowBound("guard", { offset }), undefined, dialect),
        ask(`offset ${offset} on ${dialect}`, rowBound("ask", { source: "query", offset }), undefined, dialect),
      ]),
    ]),
    ...[0, 1, 9_999_999_999].map(offset => ask(`an injected limit next to offset ${offset}`, rowBound("ask", { offset }))),
    ...each("an empty code and an empty error", () => ({ code: "", result: { sql: SQL, error: "" } })),
    ...each("a shared table alone", () => ({ tenantScope: scope("postgres", { scopedTables: 0, sharedReferenceTables: 1 }) })),
    ...each("rebound false", m => rowBound(m, { rebound: false })),
  ];
  it.each(accepted)("accepts $name", async ({ method, dialect = "postgres", more }) => {
    api[method] = () => ({ body: completed(dialect, method, more) });
    const { pool, call } = setup(dialect);
    expect(await call(method)).toMatchObject({ status: "completed", sql: SQL });
    expect(pool.log.filter(entry => entry === SQL)).toHaveLength(1);
  });
});

describe("the checkout", () => {
  const release = "release", destroy = "destroy";
  function shaped(names: string[], fails: string[] = []) {
    const calls: string[] = [];
    const connection = Object.fromEntries(names.map(name => [name, () => {
      calls.push(name);
      if (fails.includes(name)) throw new Error(`${name} failed`);
    }]));
    return { calls, connection };
  }
  // [dialect, what it is, its functions, those that throw, the calls that dispose of it]
  const cases: [KaiDialect, string, string[], string[], string[]][] = [
    ["postgres", "without release", ["query"], [], []],
    ["postgres", "without query", ["query2", release], [], [release]],
    ["postgres", "that is empty", [], [], []],
    ["postgres", "whose only call throws", [release], [release], [release]],
    ["mysql", "without destroy", ["query", release], [], [release]],
    ["mysql", "without release", ["query", destroy], [], [destroy]],
    ["mysql", "that is empty", [], [], []],
    ["mysql", "without query, whose destroy throws", [release, destroy], [destroy], [destroy, release]],
  ];
  const wellFormed: typeof cases = [
    ["postgres", "that is well formed", ["query", release], [], [release]],
    ["postgres", "whose release throws", ["query", release], [release], [release]],
    ["mysql", "that is well formed", ["query", release, destroy], [], [release]],
    ["mysql", "whose release throws", ["query", release, destroy], [release], [release, destroy]],
    ["mysql", "whose release and destroy throw", ["query", release, destroy], [release, destroy], [release, destroy]],
  ];

  it.each(cases)("on %s refuses a connection %s", async (dialect, _, names, fails, disposal) => {
    api.ask = () => ({ body: completed(dialect, "ask") });
    const { pool, call } = setup(dialect);
    const { calls, connection } = shaped(names, fails);
    pool.connection = () => connection;
    expect(await failure(call("ask"))).toMatchObject({ code: "INVALID_REQUEST", message: expect.stringContaining("Nothing was run on it") });
    expect(calls).toEqual(disposal);
  });

  it.each([...cases, ...wellFormed])("on %s after a reset gives back a connection %s", async (dialect, _, names, fails, disposal) => {
    api.ask = () => ({ body: completed(dialect, "ask") });
    const { pool, client, call } = setup(dialect);
    const { calls, connection } = shaped(names, fails);
    const delivery = deferred<unknown>();
    pool.connection = () => delivery.promise;
    const caught = failure(call("ask"));
    await settle();
    expect(pool.calls).toHaveLength(1);
    client.setApiKey("another");
    delivery.resolve(connection);
    expect(await caught).toMatchObject({ name: "KaizenError", code: "CLIENT_RECONFIGURED" });
    expect(calls).toEqual(disposal);
  });

  it("survives a pool that gives nothing, and a release that rejects", async () => {
    const { pool, call, client } = setup();
    pool.connection = () => undefined;
    expect(await failure(call("ask"))).toMatchObject({ code: "INVALID_REQUEST" });
    const delivery = deferred<unknown>();
    pool.connection = () => delivery.promise;
    const caught = failure(call("ask"));
    await settle();
    client.setBaseUrl("https://other.example.com");
    delivery.resolve({ query: () => undefined, release: () => Promise.reject(new Error("later")) });
    expect(await caught).toMatchObject({ code: "CLIENT_RECONFIGURED" });
  });

  it("takes one connection for each run and leaves the runner's checks of a MySQL pool in force", async () => {
    api.ask = () => ({ body: completed("mysql", "ask") });
    const { pool, call } = setup("mysql");
    await call("ask");
    await call("ask");
    expect(pool.calls).toEqual(["getConnection", "getConnection"]);
    const config = (pool.db as unknown as { pool: { config: { connectionConfig: Record<string, unknown> } } }).pool.config.connectionConfig;
    for (const [name, value] of [["multipleStatements", true], ["queryFormat", () => ""]] as const) {
      config[name] = value;
      expect(await failure(call("ask"))).toMatchObject({ code: "INVALID_REQUEST", message: expect.stringContaining(name) });
      delete config[name];
    }
    expect(pool.calls).toHaveLength(2);
  });

  it("passes the options of the run on", async () => {
    const { pool, call } = setup("postgres", { timeoutMs: 750, rlsSetting: "app.current_tenant" });
    const seen: unknown[] = [];
    const client = await (pool.db as unknown as { connect(): Promise<{ query(sql: string, values?: unknown): unknown }> }).connect();
    const query = client.query.bind(client);
    client.query = (sql, values) => { if (values) seen.push(values); return query(sql); };
    await call("ask");
    expect(seen).toEqual([["750ms"], ["app.current_tenant", "org_acme"]]);
  });

  it.each(DIALECTS)("passes an error of the %s database on unchanged", async (dialect) => {
    api.ask = () => ({ body: completed(dialect, "ask") });
    const { pool, call } = setup(dialect);
    const thrown = Object.assign(new Error(`bad ${KEY}`), { code: "42P01", cause: { token: "kzt_v1.kept" } });
    pool.onQuery = (sql) => { if (sql === SQL) throw thrown; };
    expect(await failure(call("ask"))).toBe(thrown);
    expect(thrown.message).toBe(`bad ${KEY}`);
    pool.connection = () => { throw thrown; };
    expect(await failure(call("ask"))).toBe(thrown);
  });
});

describe("a reset of the client", () => {
  const resets: [string, (client: ReturnType<typeof setup>["client"]) => void][] = [
    ["setApiKey", client => client.setApiKey("kz_mint_another_key_1")], ["setBaseUrl", client => client.setBaseUrl("https://other.example.com")],
  ];
  describe.each(resets)("with %s", (_, reset) => {
    it("during the mint stops the call, and the next call mints again", async () => {
      const { client, pool, call } = setup();
      const held = deferred<Answer>();
      const mint = api.mint;
      api.mint = () => held.promise;
      const caught = failure(call("ask"));
      await settle();
      reset(client);
      held.resolve({ body: mintReply("kzt_v1.old") });
      expect(await caught).toMatchObject({ code: "CLIENT_RECONFIGURED" });
      expect(api.of("mint").map(sent => [sent.url.startsWith("https://api.example.com/"), sent.bearer, sent.signal.aborted])).toEqual([[true, KEY, true]]);
      expect(api.of("ask")).toEqual([]);
      untouched(pool);
      api.mint = mint;
      await call("ask");
      expect(api.of("ask").map(sent => sent.bearer)).toEqual(["kzt_v1.token-2"]);
    });

    it.each(METHODS)("during %s keeps the endpoint of the request, and runs nothing", async (method) => {
      const { client, pool, call } = setup();
      const held = deferred<Answer>();
      api[method] = () => held.promise;
      const caught = failure(call(method));
      await settle();
      reset(client);
      const [sent] = api.of(method);
      expect([sent.url.startsWith("https://api.example.com/"), sent.bearer]).toEqual([true, "kzt_v1.token-1"]);
      held.resolve({ body: completed("postgres", method) });
      expect(await caught).toMatchObject({ code: "CLIENT_RECONFIGURED" });
      untouched(pool);
    });

    it.each([401, 400, 503])("before a %i arrives sends nothing more", async (status) => {
      const { client, pool, call } = setup();
      const held = deferred<Answer>();
      api.ask = () => held.promise;
      const caught = failure(call("ask"));
      await settle();
      reset(client);
      held.resolve({ status, body: {} });
      expect(await caught).toMatchObject({ code: "CLIENT_RECONFIGURED" });
      expect(api.sent.map(sent => sent.route)).toEqual(["mint", "ask"]);
      untouched(pool);
    });

    it("before a reply that runs nothing still ends the call", async () => {
      const { client, call } = setup();
      const held = deferred<Answer>();
      api.ask = () => held.promise;
      const caught = failure(call("ask"));
      await settle();
      reset(client);
      held.resolve({ body: { status: "abstained", code: "model_abstained" } });
      expect(await caught).toMatchObject({ code: "CLIENT_RECONFIGURED" });
    });

    // Every step between the arrival of the reply and the end of the call is one turn of the
    // microtask queue. The reset comes after each number of turns, until the call has ended.
    const kinds: [string, Method | "clarify", Answer, object][] = [
      ["a clarification", "clarify", { body: clarification() }, { status: "needs_clarification" }],
      ["an abstention from ask", "ask", { body: { status: "abstained", code: "model_abstained" } }, { status: "abstained" }],
      ["an abstention from guard", "guard", { body: { status: "abstained", code: "model_abstained" } }, { status: "abstained" }],
      ["a rejection", "ask", { body: { status: "rejected", result: { error: "no" } } }, { status: "rejected" }],
      ["a rejection with a 400", "guard", { status: 400, body: {} }, { status: "rejected" }],
      ["an HTTP error from ask", "ask", { status: 503, body: {} }, { name: "KaizenError", status: 503 }],
      ["an HTTP error from guard", "guard", { status: 422, body: {} }, { name: "KaizenError", status: 422 }],
      ["a reply that is refused", "ask", { status: 202 }, { name: "KaizenError", code: "INVALID_RESPONSE" }],
      ["a reply without a proof", "ask", { body: { status: "completed" } }, { name: "KaizenError", code: "INVALID_RESPONSE" }],
    ];
    it.each(kinds)("ends the call with %s as long as the call is open", async (_name, method, reply, end) => {
      let open = 0;
      for (let turns = 0; ; turns++) {
        expect(turns).toBeLessThan(200);
        const { client, pool, tenant, call } = setup();
        const held = deferred<Answer>();
        api[method === "guard" ? "guard" : "ask"] = () => held.promise;
        const running = method === "clarify" ? tenant.ask("q", { clarifications: "stateless" }) : call(method);
        const ended = running.catch((error: unknown) => error);
        await settle();
        held.resolve(reply);
        for (let turn = 0; turn < turns; turn++) await Promise.resolve();
        const pending = inspect(running).includes("<pending>");
        reset(client);
        expect(await ended).toMatchObject(pending ? { code: "CLIENT_RECONFIGURED", status: undefined } : end);
        untouched(pool);
        if (!pending) break;
        open++;
      }
      expect(open).toBeGreaterThan(5); // it did come between the steps
    });

    it("after the proof and before the checkout leaves the pool alone", async () => {
      const { client, pool, call } = setup();
      const real = tenantInternals.requireProof;
      vi.spyOn(tenantInternals, "requireProof").mockImplementation((...args) => { real(...args); reset(client); });
      expect(await failure(call("ask"))).toMatchObject({ code: "CLIENT_RECONFIGURED" });
      untouched(pool);
    });

    it("ends an open clarification", async () => {
      const { client, tenant } = setup();
      api.ask = () => ({ body: clarification() });
      const asked = await tenant.ask("q", { clarifications: "stateless" }) as KaiNeedsClarification;
      reset(client);
      const before = api.sent.length;
      expect(await failure(asked.answer("o1"))).toMatchObject({ code: "CLIENT_RECONFIGURED" });
      expect(api.sent).toHaveLength(before);
    });

    it("while the checkout is pending gives the connection back unused", async () => {
      const { client, pool, call } = setup();
      const connection = await (pool.db as unknown as { connect(): Promise<unknown> }).connect();
      const held = deferred<unknown>();
      pool.connection = () => held.promise;
      const caught = failure(call("ask"));
      await settle();
      reset(client);
      held.resolve(connection);
      expect(await caught).toMatchObject({ code: "CLIENT_RECONFIGURED" });
      expect(pool.log).toEqual(["release"]);
    });

    it("while a checkout is pending that then fails still ends the call", async () => {
      const { client, pool, call } = setup();
      const held = deferred<unknown>();
      pool.connection = () => held.promise;
      const caught = failure(call("ask"));
      await settle();
      reset(client);
      held.reject(new Error("timeout exceeded when trying to connect"));
      expect(await caught).toMatchObject({ code: "CLIENT_RECONFIGURED" });
      expect(pool.log).toEqual([]);
    });

    it("after BEGIN lets the run finish", async () => {
      const { client, pool, call } = setup();
      const held = deferred();
      pool.onQuery = sql => sql === "BEGIN READ ONLY" ? held.promise : undefined;
      const run = call("ask");
      await settle();
      expect(pool.log).toEqual(["BEGIN READ ONLY"]);
      reset(client);
      held.resolve();
      expect(await run).toMatchObject({ status: "completed", rows: [{ id: 1 }] });
      expect(pool.log.slice(-3)).toEqual([SQL, "COMMIT", "release"]);
    });
  });
});

describe("a redirect, through the real fetch", () => {
  const STEPS = ["mint", "ask", "answer", "guard"] as const;
  type Step = (typeof STEPS)[number];
  function replyFor(step: Step): Record<string, unknown> {
    switch (step) {
      case "mint": return mintReply("kzt_v1.token-1");
      case "ask": case "answer": return completed("postgres", "ask");
      case "guard": return completed("postgres", "guard");
    }
  }

  /** An API on this machine that redirects one step to an address with a reply that would be accepted. */
  async function serve(redirected?: Step, status = 302) {
    vi.unstubAllGlobals(); // the fake of the other tests
    const requests: string[] = [];
    const server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => { text += chunk; }).on("end", () => {
        const url = request.url ?? "";
        const match = /^\/final\/(\w+)$/.exec(url)?.[1];
        const final = STEPS.find((candidate) => candidate === match);
        const step: Step = final ?? (url.endsWith("/tenant-tokens") ? "mint" : url.endsWith("/queries/verify") ? "guard"
          : text.includes("clarificationReply") ? "answer" : "ask");
        requests.push(final ? `${request.method} final` : step);
        if (!final && step === redirected) {
          response.writeHead(status, { Location: `/final/${step}` }).end(JSON.stringify(replyFor(step)));
        } else {
          const reply = step === "ask" && text.includes("stateless") ? clarification() : replyFor(step);
          response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
        }
      });
    });
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
    onTestFinished(async () => {
      server.closeAllConnections();
      await new Promise((done) => { server.close(done); });
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { pool, tenant } = setup("postgres", { baseUrl });
    const call = async (step: Step) => {
      if (step === "guard") return tenant.guard(SQL);
      if (step !== "answer") return tenant.ask("q");
      return (await tenant.ask("q", { clarifications: "stateless" }) as KaiNeedsClarification).answer("o1");
    };
    return { baseUrl, requests, pool, call };
  }

  const cases = STEPS.flatMap(step => [301, 302, 303, 307, 308].flatMap(status =>
    (step === "mint" ? METHODS : [step]).map(method => ({ step, status, method }))));
  it.each(cases)("$status of $step is refused and not followed ($method)", async ({ step, status, method }) => {
    const { baseUrl, requests, pool, call } = await serve(step, status);
    const error = await failure(call(method));
    expect(error).toMatchObject({
      code: "INVALID_RESPONSE", message: "The API sent a reply that this version of the SDK does not know", status: undefined, data: undefined,
    });
    expect(requests).toEqual({ mint: ["mint"], ask: ["mint", "ask"], answer: ["mint", "ask", "answer"], guard: ["mint", "guard"] }[step]);
    untouched(pool);
    // A fetch that follows it would have got the reply.
    const path = { mint: "/tenant-tokens", ask: "/ask", answer: "/ask", guard: "/queries/verify" }[step];
    const followed = await fetch(`${baseUrl}${path}`, { method: "POST", body: step === "answer" ? '{"clarificationReply":1}' : "{}" });
    expect([followed.status, await followed.json()]).toEqual([200, replyFor(step)]);
    expect(requests.at(-1)).toBe(status < 304 ? "GET final" : "POST final");
  });

  it.each(["ask", "answer", "guard"] as const)("without one, %s completes", async (step) => {
    const { pool, call } = await serve();
    expect(await call(step)).toMatchObject({ status: "completed" });
    expect(pool.calls).toEqual(["connect"]);
  });
});

describe("a redirect that fetch follows although it is told not to", () => {
  const UNKNOWN = { code: "INVALID_RESPONSE", message: "The API sent a reply that this version of the SDK does not know", status: undefined, data: undefined };

  // Under a 401 the token stays, and under a 503 no old one is used: the API itself said neither.
  it.each(METHODS.flatMap(method => [200, 400, 401, 503].map(status => [method, status] as const)))(
    "ends %s with a %i of the other address", async (method, status) => {
      let now = 0;
      vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
      const { call, pool } = setup();
      const { mint, [method]: reply } = api;
      api[method] = async (sent, count) => ({ ...await reply(sent, count), status, redirected: true });
      expect(await failure(call(method))).toMatchObject(UNKNOWN);
      api[method] = reply;
      untouched(pool);
      expect(await call(method)).toMatchObject({ status: "completed" });
      expect(api.of(method).map(({ bearer }) => bearer)).toEqual(["kzt_v1.token-1", "kzt_v1.token-1"]);

      pool.calls.length = pool.log.length = 0;
      now = 240_000;
      api.mint = async (sent, count) => ({ ...await mint(sent, count), status, redirected: true });
      expect(await failure(call(method))).toMatchObject(UNKNOWN);
      expect([api.of("mint").length, api.of(method).length]).toEqual([2, 2]);
      untouched(pool);
    });

  it("ends an answer to a clarification", async () => {
    const { tenant, pool } = setup();
    api.ask = () => ({ body: clarification() });
    const asked = await tenant.ask("q", { clarifications: "stateless" }) as KaiNeedsClarification;
    api.ask = () => ({ body: completed("postgres", "ask"), redirected: true });
    expect(await failure(asked.answer("o1"))).toMatchObject(UNKNOWN);
    untouched(pool);
  });
});
