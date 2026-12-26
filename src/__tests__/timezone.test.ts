import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { HttpClient } from "../core/http";
import type {
  AkumaQueryExecution, AkumaInteractiveQueryResponse, AkumaTenantScopeReceipt, AkumaTenantTokenRequest, AkumaVerifiedExecutor,
} from "../index";

const SQL = "SELECT i.id FROM public.invoices AS i WHERE i.org_id = 'a'";
const zone = "America/Chicago";
const TIMEOUT = "SELECT pg_catalog.set_config('statement_timeout', $1, true)";
const ZONE = "SELECT pg_catalog.set_config('TimeZone', $1, true)";
const SETTING = "SELECT pg_catalog.set_config($1, $2, true)";
const options = { tenantId: "a", rlsSetting: "app.tenant" };
const kai = new AkumaClient(undefined as unknown as HttpClient);

const scope = (change: Partial<AkumaTenantScopeReceipt> = {}): AkumaTenantScopeReceipt =>
  ({ mode: "column_ast", verified: true, scopedTables: 1, sharedReferenceTables: 0, rlsArmed: false, checker: "sql_parser_pg", ...change });
const plain: AkumaInteractiveQueryResponse = { status: "completed", result: { sql: `${SQL};` }, tenantScope: scope() } as AkumaInteractiveQueryResponse;
const zoned: AkumaInteractiveQueryResponse = {
  ...plain, tenantScope: scope({ checker: "sql_parser_pg+session_tz" }),
  reporting: { verified: true, checker: "reporting_ast_pg", timezone: zone, rules: { requiredFilters: 0, enumColumns: 0, unitColumns: 0, measures: [] } },
};

/** A client that fails at the given texts and never answers at `stuck`. */
function client(fail: Record<string, unknown> = {}, { answer, stuck }: { answer?: string; stuck?: string } = {}) {
  const calls: unknown[][] = [];
  const query = async (...args: unknown[]) => {
    calls.push(args);
    const [text, values] = args as [string, unknown[]?];
    if (text === stuck) return new Promise(() => undefined);
    if (text in fail) throw fail[text];
    return { rows: [text === ZONE ? { set_config: answer ?? values?.[0] } : { id: 1 }], fields: [{ name: "id" }] };
  };
  return { calls, query };
}
type Client = ReturnType<typeof client>;
const as = (executor: unknown) => executor as AkumaVerifiedExecutor;

afterEach(() => vi.useRealTimers());

describe("replies with a time zone", () => {
  it("sets the zone before the SQL, which goes as text only", async () => {
    const setup = [["BEGIN READ ONLY"], [TIMEOUT, ["5000ms"]], [ZONE, [zone]], [SETTING, ["app.tenant", "a"]]];
    const pooled = { ...client(), release: vi.fn() };
    const pool = { connect: async () => pooled, query: vi.fn(), totalCount: 1 };
    const borrowed = { ...client(), connect: vi.fn(), release: vi.fn() };
    const own = { ...client(), connect: vi.fn(), end: vi.fn() };
    for (const [executor, used] of [[pool, pooled], [borrowed, borrowed], [own, own]] as const) {
      expect(await kai.executeVerified(zoned, as(executor), { ...options, expectedTimezone: zone })).toEqual([{ id: 1 }]);
      expect(used.calls).toEqual([...setup, [SQL], ["COMMIT"]]);
    }
    expect(pooled.release.mock.calls).toEqual([[]]);
    // The runner leaves a client that works to its caller.
    for (const spy of [pool.query, borrowed.connect, borrowed.release, own.connect, own.end]) expect(spy).not.toHaveBeenCalled();

    const plainClient = client();
    await kai.executeVerified(plain, as(plainClient), options);
    expect(plainClient.calls).toEqual([setup[0], setup[1], setup[3], [SQL], ["COMMIT"]]);
  });

  it("refuses, before any call, an executor whose connection it cannot close", async () => {
    const { calls, query } = client();
    const runner = vi.fn(async (run: (c: unknown) => unknown) => run({ query, release: vi.fn() }));
    const refused = { code: "INVALID_REQUEST" };
    await expect(kai.executeVerified(zoned, as(runner), options))
      .rejects.toMatchObject({ ...refused, message: "a time zone reply requires a pool or a client, not a function executor" });
    expect(runner).not.toHaveBeenCalled();
    await expect(kai.executeVerified(zoned, as({ query }), options)).rejects.toMatchObject(refused);
    await expect(kai.executeVerified(zoned, as({ connect: async () => ({ query, end: vi.fn() }) }), options)).rejects.toMatchObject(refused);
    expect(calls).toEqual([]);
    // Each of them still runs a reply without a zone.
    for (const executor of [runner, { query }, { connect: async () => ({ query }) }]) {
      expect(await kai.executeVerified(plain, as(executor), options)).toEqual([{ id: 1 }]);
    }
  });

  it("runs only the zone that the caller expects", async () => {
    for (const [reply, expectedTimezone] of [[zoned, "UTC"], [zoned, ""], [plain, zone]] as const) {
      const { calls, query } = client();
      await expect(kai.executeVerified(reply, as({ query, end: vi.fn() }), { ...options, expectedTimezone })).rejects.toMatchObject({ code: "TIMEZONE_MISMATCH" });
      expect(calls).toEqual([]);
    }
    expect(await kai.executeVerified(plain, as(client()), { ...options, expectedTimezone: undefined })).toEqual([{ id: 1 }]);
  });

  it("stops when PostgreSQL does not set the zone", async () => {
    const lost = Object.assign(new Error("lost"), { code: "57P01" });
    const cases: [Client, object][] = [
      [client({ [ZONE]: Object.assign(new Error("invalid value"), { code: "22023" }) }), { code: "TIMEZONE_UNSUPPORTED" }],
      [client({}, { answer: "UTC" }), { code: "TIMEZONE_UNSUPPORTED" }],
      [client({ [ZONE]: lost }), lost],
    ];
    for (const [used, error] of cases) {
      const release = vi.fn();
      await expect(kai.executeVerified(zoned, as({ connect: async () => ({ ...used, release }) }), options)).rejects.toMatchObject(error);
      expect(used.calls.map(([text]) => text)).toEqual(["BEGIN READ ONLY", TIMEOUT, ZONE, "ROLLBACK"]);
      expect(release.mock.calls).toEqual([[undefined]]);
    }
  });
});

describe("a connection whose transaction may still be open", () => {
  const broken = new Error("rollback failed");
  const steps = ["BEGIN READ ONLY", TIMEOUT, ZONE, SETTING, SQL, "COMMIT"];

  it.each(steps)("is closed when %s and ROLLBACK fail", async (step) => {
    const failed = new Error("step failed");
    for (const reply of step === ZONE ? [zoned] : [zoned, plain]) {
      const release = vi.fn();
      const pool = { connect: async () => ({ ...client({ [step]: failed, ROLLBACK: broken }), release }) };
      await expect(kai.executeVerified(reply, as(pool), options)).rejects.toBe(failed);
      expect(release.mock.calls).toEqual([[broken]]);
      // After a ROLLBACK that works, the client goes back.
      release.mockClear();
      await expect(kai.executeVerified(reply, as({ connect: async () => ({ ...client({ [step]: failed }), release }) }), options)).rejects.toBe(failed);
      expect(release.mock.calls).toEqual([[undefined]]);
    }
    for (const close of ["release", "end"]) {
      const spy = vi.fn(() => { throw new Error("close failed"); });
      await expect(kai.executeVerified(zoned, as({ ...client({ [step]: failed, ROLLBACK: broken }), [close]: spy }), options)).rejects.toBe(failed);
      expect(spy.mock.calls).toEqual([close === "release" ? [broken] : []]);
      expect(Reflect.get(failed, "rollbackError")).toBe(broken);
      spy.mockClear();
      await expect(kai.executeVerified(zoned, as({ ...client({ [step]: failed }), [close]: spy }), options)).rejects.toBe(failed);
      expect(spy).not.toHaveBeenCalled();
      // Without a zone, the caller still closes its own client.
      await expect(kai.executeVerified(plain, as({ ...client({ [SQL]: failed, ROLLBACK: broken }), [close]: spy }), options)).rejects.toBe(failed);
      expect(spy).not.toHaveBeenCalled();
    }
  });

  // An EventEmitter such as pg's client throws an "error" event that nobody listens to.
  it("does not end the process when it is lost", async () => {
    const lost = new Error("terminated");
    const heard: string[] = [];
    const listeners = new Set<() => void>();
    const pooled = {
      query: async (text: string) => {
        if (text === "BEGIN READ ONLY") return { rows: [] };
        heard.push(listeners.size === 1 ? text : `nobody hears ${text}`);
        throw lost;
      },
      on: (event: string, listener: () => void) => { if (event === "error") listeners.add(listener); },
      off: (event: string, listener: () => void) => { if (event === "error") listeners.delete(listener); },
      release: vi.fn(() => { heard.push(`release with ${listeners.size}`); }),
    };
    await expect(kai.executeVerified(plain, as({ connect: async () => pooled }), options)).rejects.toBe(lost);
    expect(heard).toEqual([TIMEOUT, "ROLLBACK", "release with 1"]);
    expect(listeners.size).toBe(0);
  });

  it("is closed when ROLLBACK does not end", async () => {
    vi.useFakeTimers();
    const failed = new Error("step failed");
    for (const reply of [zoned, plain]) {
      const release = vi.fn();
      const result = expect(kai.executeVerified(reply, as({ connect: async () => ({ ...client({ [SQL]: failed }, { stuck: "ROLLBACK" }), release }) }), options)).rejects.toBe(failed);
      await vi.advanceTimersByTimeAsync(4999);
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(release.mock.calls).toEqual([[expect.any(Error)]]);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ROLLBACK", "SET SESSION max_execution_time = 0"])("is destroyed on MySQL when %s does not end", async (stuck) => {
    vi.useFakeTimers();
    const conn = {
      query: vi.fn(async ({ sql }: { sql: string }) => {
        if (sql === stuck) return new Promise(() => undefined);
        if (sql === "SELECT VERSION()") return [[{ v: "8.0.46" }], []];
        return [[sql.startsWith("SELECT @@") ? { m: "", c: "utf8mb4", n: "utf8mb4", t: 0 } : { id: 1 }], [{ name: "id" }]];
      }),
      destroy: vi.fn(), release: vi.fn(),
    };
    const reply = { ...plain, tenantScope: scope({ checker: "sql_parser_mysql" }) };
    const result = expect(kai.executeVerified(reply, as({ getConnection: async () => conn }), { tenantId: "a" })).rejects.toThrow("Cleanup took too long");
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect([conn.destroy.mock.calls.length, conn.release.mock.calls.length]).toEqual([1, 0]);
  });
});

describe("tenantScope.checker", () => {
  const checkers = [
    "sql_parser_pg", "sql_parser_pg+db_txn", "sql_parser_pg+session_tz", "sql_parser_pg+db_txn+session_tz",
    "sql_parser_pg+row_probe", "sql_parser_pg+db_txn+row_probe", "sql_parser_pg+session_tz+row_probe", "sql_parser_pg+db_txn+session_tz+row_probe",
    "sql_parser_mysql", "sql_parser_mysql+row_probe",
  ] as const;
  const modes = ["column_ast", "column_ast_and_rls", "schema_per_tenant"] as const;

  it("is valid in 24 of 60 combinations, in a response and at the runner", async () => {
    let valid = 0;
    for (const mode of modes) for (const checker of checkers) for (const rlsArmed of [false, true]) {
      const mysql = checker.includes("mysql");
      const reply: AkumaInteractiveQueryResponse = {
        ...(checker.includes("+session_tz") ? zoned : plain), result: { sql: SQL }, tenantScope: scope({ mode, checker, rlsArmed }),
        ...(checker.endsWith("+row_probe") && { rowBound: { cap: 3, sqlLimit: 4, source: "injected", probe: true, probeRequested: true } }),
      } as AkumaInteractiveQueryResponse;
      const expected = mode === "column_ast_and_rls" ? rlsArmed && checker.includes("+db_txn") : !rlsArmed;
      const parsed = await new AkumaClient({ post: async () => reply } as unknown as HttpClient)
        .queryInteractive({ dialect: "postgres", prompt: "p" }).then(() => true, () => false);
      const connect = vi.fn(async () => { throw new Error("connected"); });
      const reached = await kai.executeVerified(reply, as(mysql ? { getConnection: connect } : { connect }), mysql ? { tenantId: "a" } : options)
        .catch((error: Error) => error.message === "connected");
      expect([parsed, reached, connect.mock.calls.length === 1], `${mode}, ${checker}, armed ${rlsArmed}`).toEqual([expected, expected, expected]);
      if (expected) valid++;
    }
    expect(valid).toBe(24);
  });

  it("is refused when it is not in the table", async () => {
    for (const checker of ["sql_parser_mysql+session_tz", "sql_parser_mysql+db_txn", "sql_parser_pg+session_tz+db_txn", "sql_parser_pg+row_probe+session_tz", "sql_parser_mysql+session_tz+row_probe", "sql_parser_pg ", "", "constructor", "__proto__", null, 1]) {
      const reply = { ...zoned, tenantScope: { ...scope(), checker } } as unknown as AkumaInteractiveQueryResponse;
      await expect(kai.executeVerified(reply, as({ connect: vi.fn() }), options), String(checker)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
  });

  // A checker compared elsewhere would miss a value that is added later. The type
  // of the receipt has the same values, and the compiler ties the table to it.
  it("is a string only in the table", () => {
    const found: string[] = [];
    const files = readdirSync(new URL("..", import.meta.url), { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ts") && !name.includes("__tests__"));
    for (const name of files) {
      const source = ts.createSourceFile(name, readFileSync(new URL(`../${name}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node, table: boolean) => {
        const inTable = table || (ts.isVariableDeclaration(node) && node.name.getText() === "TENANT_SCOPE_CHECKERS");
        const text = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isRegularExpressionLiteral(node);
        if (text && node.text.includes("sql_parser_") && !ts.isLiteralTypeNode(node.parent)) found.push(`${inTable ? "table" : name}: ${node.text}`);
        ts.forEachChild(node, child => visit(child, inTable));
      };
      visit(source, false);
    }
    expect(files.length).toBeGreaterThan(5);
    expect(found).toEqual(checkers.map(checker => `table: ${checker}`));
  });
});

describe("requests", () => {
  it("mints a token for a time zone, and refuses a token for another one", async () => {
    const token = { sourceId: "s", mode: "column_scope", policyRevision: 2, token: "kzt_v1.example", expiresAt: "2026-01-02T01:00:00Z" };
    const mint = async (timezone: unknown, response: object) => {
      const post = vi.fn().mockResolvedValue(response);
      const request = { tenantValue: "a", ...(timezone !== undefined && { timezone }) } as AkumaTenantTokenRequest;
      const result = await new AkumaClient({ post } as unknown as HttpClient).mintTenantToken("s", request).catch((error: { code: string }) => error.code);
      return { result, sent: post.mock.calls.map(([, body]) => JSON.parse(JSON.stringify(body))) };
    };
    const zonedToken = { ...token, timezone: zone };
    expect(await mint(zone, zonedToken)).toEqual({ result: zonedToken, sent: [{ tenantValue: "a", timezone: zone }] });
    expect(await mint(undefined, token)).toEqual({ result: token, sent: [{ tenantValue: "a" }] });
    for (const [timezone, response] of [[zone, token], [zone, { ...token, timezone: "UTC" }], [undefined, zonedToken], [zone, { ...token, timezone: null }]] as const) {
      expect((await mint(timezone, response)).result).toBe("INVALID_RESPONSE");
    }
    for (const timezone of ["", " ", "+05:30", "America/New York", "a/b/c/d", "UTC\n", "a".repeat(65), null, 1]) {
      expect(await mint(timezone, zonedToken)).toEqual({ result: "INVALID_REQUEST", sent: [] });
    }
  });

  it("declares the execution only when the caller does", async () => {
    for (const execution of [undefined, { sessionTimezone: true }, { sessionTimezone: false }, { sessionTimezone: true, rowProbe: true }] as (AkumaQueryExecution | undefined)[]) {
      const post = vi.fn().mockResolvedValue({ status: "abstained" });
      const request = vi.fn().mockResolvedValue({ status: "abstained" });
      const akuma = new AkumaClient({ post, request } as unknown as HttpClient);
      const extra = execution && { execution };
      const query = { dialect: "postgres", prompt: "p", ...extra } as const;
      await akuma.queryInteractive(query);
      expect(post).toHaveBeenLastCalledWith("/v1/akuma/queries/interactive", { dialect: "postgres", prompt: "p", ...extra });
      await akuma.consumeClarification({ clarificationToken: "c", optionId: "o", idempotencyKey: "k", ...extra });
      expect(Object.keys(request.mock.calls[0][2])).toEqual(["clarificationToken", "optionId", ...(execution ? ["execution"] : [])]);
      expect(request.mock.calls[0][2]).toEqual({ clarificationToken: "c", optionId: "o", ...extra });
      // The other endpoint does not know the member.
      await akuma.query(query);
      expect(post).toHaveBeenLastCalledWith("/v1/akuma/query", { dialect: "postgres", prompt: "p" });
      expect("execution" in query).toBe(execution !== undefined);
    }
  });
});
