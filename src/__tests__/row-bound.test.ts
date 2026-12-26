import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { KaizenError, KaizenResultTruncatedError } from "../core/errors";
import type { HttpClient } from "../core/http";
import type {
  AkumaInteractiveQueryResponse, AkumaPgClientLike, AkumaRowBound, AkumaTenantScopeReceipt,
} from "../types/akuma";
import contract from "./row_bound_contract.json";

// The fixture is shared byte for byte with the server and the other SDKs.
const kai = new AkumaClient({} as HttpClient);
const parse = (body: unknown) =>
  new AkumaClient({ post: vi.fn().mockResolvedValue(body) } as unknown as HttpClient)
    .queryInteractive({ dialect: "postgres", prompt: "Rows?" });
const isMySql = (checker: string) => contract.checkers.some(c => c.checker === checker && c.dialect === "mysql");
const receipt = (checker: string) =>
  ({ mode: "column_ast", verified: true, rlsArmed: false, scopedTables: 1, sharedReferenceTables: 0, checker });
const probeBound = { cap: 3, sqlLimit: 4, source: "injected", probe: true, probeRequested: true };
const boundFor = (checker: string) => contract.checkers.find(c => c.checker === checker)?.rowProbe
  ? probeBound : { ...probeBound, sqlLimit: 3, probe: false, probeRequested: false };
const SQL = "SELECT id FROM s.t LIMIT 4";
// A null rowBound in the fixture is a reply without the member.
const reply = (checker: string, rowBound: unknown, sql = SQL) => ({
  status: "completed", result: { sql }, tenantScope: receipt(checker), ...(rowBound === null ? {} : { rowBound }),
  ...(contract.checkers.some(c => c.checker === checker && c.sessionTz) && { reporting: {
    verified: true, checker: "reporting_ast_pg", timezone: "Europe/Paris",
    rules: { requiredFilters: 0, enumColumns: 0, unitColumns: 0, measures: [] },
  } }),
}) as unknown as AkumaInteractiveQueryResponse;
const options = { tenantId: "a" };
const ZONE = "SELECT pg_catalog.set_config('TimeZone', $1, true)";

/** A driver that returns `fetched` rows, whatever the SQL says. */
function driver(checker: string, fetched: number, sql = SQL) {
  const rows = Array.from({ length: fetched }, (_, i) => ({ id: i }));
  const texts: string[] = [];
  const answer = (text: string, values?: readonly unknown[]): { id?: number; [key: string]: unknown }[] => {
    texts.push(text);
    if (text === ZONE) return [{ set_config: values?.[0] }];
    if (text === "SELECT VERSION()") return [{ v: "8.0.46" }];
    if (text.startsWith("SELECT @@")) return [{ mode: "", client: "utf8mb4", connection: "utf8mb4", saved: 0 }];
    return text === sql ? rows : [];
  };
  const executor = isMySql(checker)
    ? { destroy: vi.fn(), query: async ({ sql: text }: { sql: string }) => [answer(text), [{ name: "id" }]] as [unknown, unknown] }
    : { end: vi.fn(), query: async (text: string, values?: readonly unknown[]) => ({ rows: answer(text, values), fields: [{ name: "id" }] }) } as AkumaPgClientLike;
  return { executor, rows, texts };
}

describe("tenant checkers", () => {
  it("accepts the 24 valid combinations of 60", async () => {
    let accepted = 0;
    for (const { checker, dbTxn } of contract.checkers) {
      for (const mode of ["column_ast", "schema_per_tenant", "column_ast_and_rls"]) {
        for (const rlsArmed of [false, true]) {
          const body = { ...reply(checker, boundFor(checker)), tenantScope: { ...receipt(checker), mode, rlsArmed } };
          if (rlsArmed === (mode === "column_ast_and_rls") && (!rlsArmed || dbTxn)) {
            accepted++;
            expect((await parse(body)).tenantScope).toEqual(body.tenantScope);
          } else {
            await expect(parse(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
          }
        }
      }
    }
    expect(accepted).toBe(24);
  });

  it("refuses every other value at parse and before any I/O", async () => {
    const connect = vi.fn();
    for (const checker of [...contract.invalidCheckers, null, 1, ["sql_parser_pg"]]) {
      const body = reply(checker as string, boundFor("sql_parser_pg"));
      await expect(parse(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
      await expect(kai.executeVerifiedResult(body, { connect }, options)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it("names a checker value only in the lookup table and its type", () => {
    const root = join(__dirname, "..");
    const found = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter(name => name.endsWith(".ts") && !name.startsWith("__tests__"))
      .flatMap((name) => {
        const code = readFileSync(join(root, name), "utf8").replace(/\/\*[^]*?\*\/|\/\/.*/g, "");
        return [...code.matchAll(/["'`]sql_parser_[^"'`]*["'`]/g)].map(match => `${name}:${match[0]}`);
      });
    const values = contract.checkers.map(c => `"${c.checker}"`);
    expect(found.sort()).toEqual(["clients/akuma.ts", "types/akuma.ts"].flatMap(name => values.map(v => `${name}:${v}`)).sort());
  });
});

describe("rowBound", () => {
  it.each(contract.rowBounds)("$name", async ({ checker, rowBound, valid }) => {
    const body = reply(checker, rowBound);
    const { executor, texts } = driver(checker, 0);
    if (!valid) {
      await expect(parse(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
      for (const run of [kai.executeVerified.bind(kai), kai.executeVerifiedResult.bind(kai)]) {
        await expect(run(body, executor, options)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      }
      expect(texts).toEqual([]);
      return;
    }
    const parsed = await parse(body);
    expect(parsed.rowBound).toEqual(rowBound ?? undefined);
    const cap = (rowBound as AkumaRowBound).cap;
    const run = kai.executeVerifiedResult(parsed, executor, options);
    if (cap > 1000) {
      await expect(run).rejects.toMatchObject({ code: "INVALID_REQUEST", message: `This runner reads at most 1000 rows and the reply's cap is ${cap}. Use executeVerifiedStream.` });
      await expect(kai.executeVerified(parsed, executor, options)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(texts).toEqual([]);
    } else {
      expect(await run).toEqual({ rows: [], rowCount: 0, rowCap: cap, truncation: "none", truncated: false });
    }
  });

  it("requires a receipt and an accepted count, and rejects null", async () => {
    const bound = boundFor("sql_parser_pg");
    for (const body of [
      { ...reply("sql_parser_pg", bound), tenantScope: undefined },
      { status: "completed", result: { sql: SQL }, rowBound: bound },
      { status: "abstained", code: "row_bound_unproven", rowBound: bound },
      { status: "completed", result: { sql: SQL }, rowBound: null },
      { ...reply("sql_parser_pg", bound), rowBound: null },
      { ...reply("sql_parser_pg", bound), code: "row_bound_unproven" },
      { status: "completed", result: { sql: SQL }, code: "row_bound_unproven" },
    ]) await expect(parse(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect((await parse({ status: "abstained", code: "row_bound_unproven" })).code).toBe("row_bound_unproven");
  });

  // The count is cap + 1 without a declared probe: the case that would hand a
  // caller an unauthorized row.
  it("runs the SQL only as the bound describes it", async () => {
    for (const { dialect, sql, accepted } of contract.runnerSQL) {
      const checker = dialect === "mysql" ? "sql_parser_mysql" : "sql_parser_pg";
      const { executor, texts } = driver(checker, 1, sql);
      const run = kai.executeVerifiedResult(reply(checker, boundFor(checker), sql), executor, options);
      if (accepted) {
        expect((await run).rowCount).toBe(1);
        expect(texts.filter(text => text === sql)).toHaveLength(1);
      } else {
        await expect(run).rejects.toMatchObject({ code: "INVALID_REQUEST" });
        expect(texts).toEqual([]);
      }
    }
  });
});

describe("truncation", () => {
  it.each(contract.truncation)("$name", async ({ checker, rowBound, fetched, returned, state }) => {
    const body = reply(checker, rowBound);
    const result = driver(checker, fetched);
    const legacy = driver(checker, fetched);
    const end = (texts: string[]) => texts.filter(text => text === "COMMIT" || text === "ROLLBACK");
    if (state === "invalid") {
      for (const { executor, texts } of [result, legacy]) {
        const run = executor === result.executor ? kai.executeVerifiedResult(body, executor, options) : kai.executeVerified(body, executor, options);
        await expect(run).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        expect(end(texts)).toEqual(["ROLLBACK"]);
      }
      return;
    }
    const rows = result.rows.slice(0, returned);
    expect(await kai.executeVerifiedResult(body, result.executor, options)).toEqual({
      rows, rowCount: returned, rowCap: (rowBound as AkumaRowBound | null)?.cap ?? null, truncation: state,
      truncated: state === "exact" || state === "possible",
    });
    if (state === "exact") {
      const error = await kai.executeVerified(body, legacy.executor, options).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(KaizenResultTruncatedError);
      expect(error).toBeInstanceOf(KaizenError);
      expect(error).toMatchObject({ code: "RESULT_TRUNCATED", rowCap: returned, message:
        `The result has more rows than the cap of ${returned}. Use executeVerifiedResult to read the first ${returned} and see that rows were left out.` });
      expect(end(legacy.texts)).toEqual(["ROLLBACK"]);
    } else {
      expect(await kai.executeVerified(body, legacy.executor, options)).toEqual(rows);
    }
  });

  it("gives a callback executor only the rows it may see", async () => {
    const { executor, rows } = driver("sql_parser_pg+row_probe", 4);
    const body = reply("sql_parser_pg+row_probe", probeBound);
    const seen: unknown[] = [];
    const callback = (run: (client: AkumaPgClientLike) => Promise<Record<string, unknown>[]>) =>
      run(executor as AkumaPgClientLike).then((got) => { seen.push(got); return got; });
    expect((await kai.executeVerifiedResult(body, callback, options)).truncation).toBe("exact");
    await expect(kai.executeVerified(body, callback, options)).rejects.toMatchObject({ code: "RESULT_TRUNCATED" });
    expect(seen).toEqual([rows.slice(0, 3)]);
    await expect(kai.executeVerifiedResult(body, async () => rows, options)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
});

// A callback executor owns the connection, so it can catch a failure and return
// something else. The runner reports a result only for a transaction that ended.
describe("a callback that replaces the result", () => {
  type Rows = Record<string, unknown>[];
  type Run = (client: AkumaPgClientLike) => Promise<Rows>;
  const extra = Array.from({ length: 5 }, (_, i) => ({ id: 100 + i }));
  const methods = ["executeVerified", "executeVerifiedResult"] as const;
  const databases = [
    { checker: "sql_parser_pg", end: "COMMIT" },
    { checker: "sql_parser_pg+row_probe", end: "COMMIT" },
    { checker: "sql_parser_mysql", end: "ROLLBACK" },
    { checker: "sql_parser_mysql+row_probe", end: "ROLLBACK" },
  ];
  /** The driver, whose statement `end` fails while `broken.end` is set. */
  function breaking(checker: string, fetched: number, end: string) {
    const { executor, rows, texts } = driver(checker, fetched);
    const failure = new Error(`${end} failed`);
    const broken = { end: true };
    const query = async (text: string | { sql: string }) => {
      if (broken.end && (typeof text === "string" ? text : text.sql) === end) throw failure;
      return executor.query(text as never);
    };
    return { client: { ...executor, query } as unknown as AkumaPgClientLike, rows, texts, failure, broken };
  }

  it.each(databases)("$checker: a failed $end is never a result", async ({ checker, end }) => {
    // Four rows under a cap of three, or three where no probe asks for the fourth.
    const { probe } = boundFor(checker);
    const body = reply(checker, boundFor(checker));
    for (const fallback of [[], extra]) {
      const { client, failure } = breaking(checker, probe ? 4 : 3, end);
      const callback = (run: Run) => run(client).catch(() => fallback);
      await expect(kai.executeVerifiedResult(body, callback, options)).rejects.toBe(failure);
      // The older method refuses a cut result before the transaction can end.
      const legacy = expect(kai.executeVerified(body, callback, options)).rejects;
      await (probe ? legacy.toMatchObject({ code: "RESULT_TRUNCATED", rowCap: 3 }) : legacy.toBe(failure));
    }
  });

  it.each(databases)("$checker: a refused result keeps its own error", async ({ checker }) => {
    const { executor } = driver(checker, 5);
    const callback = (run: Run) => run(executor as AkumaPgClientLike).catch(() => []);
    for (const method of methods) {
      await expect(kai[method](reply(checker, boundFor(checker)), callback, options)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it.each(databases)("$checker: only the runner's rows are returned", async ({ checker }) => {
    const replaced: [string, (run: Run, client: AkumaPgClientLike) => Promise<Rows>][] = [
      ["never ran", async () => extra],
      ["not awaited", async (run, client) => { run(client).catch(() => undefined); return []; }],
      ["other rows", async (run, client) => { await run(client); return extra; }],
      ["no rows", async (run, client) => { await run(client); return []; }],
      ["nothing", async (run, client) => { await run(client); return undefined as unknown as Rows; }],
      ["rows added", async (run, client) => { const rows = await run(client); rows.push(...extra); return rows; }],
      ["rows replaced in place", async (run, client) => { const rows = await run(client); rows.splice(0, 2, ...extra.slice(0, 2)); return rows; }],
      ["rows reordered", async (run, client) => (await run(client)).reverse()],
      ["a row left out", async (run, client) => (await run(client)).slice(1)],
    ];
    // The last reply is from a server that sends no rowBound.
    const older = checker.endsWith("+row_probe") ? [] : [null];
    for (const bound of [boundFor(checker), ...older]) {
      for (const [name, callback] of replaced) {
        for (const method of methods) {
          const { executor } = driver(checker, 2);
          await expect(kai[method](reply(checker, bound), run => callback(run as Run, executor as AkumaPgClientLike), options), name)
            .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
      }
    }
  });

  it.each(databases)("$checker: an unchanged copy is accepted", async ({ checker }) => {
    for (const fetched of [0, 3]) {
      for (const method of methods) {
        const { executor, rows } = driver(checker, fetched);
        const got = await kai[method](reply(checker, boundFor(checker)),
          async run => [...await run(executor as AkumaPgClientLike)], options);
        expect(Array.isArray(got) ? got : got.rows).toEqual(rows);
      }
    }
  });

  it.each(databases)("$checker: a change after the callback returns never reaches the result", async ({ checker }) => {
    const { probe } = boundFor(checker);
    for (const method of methods) {
      const { executor } = driver(checker, 3);
      let held: Rows = [];
      const got = await kai[method](reply(checker, boundFor(checker)), async (run) => {
        held = await run(executor as AkumaPgClientLike);
        queueMicrotask(() => queueMicrotask(() => held.push({ id: 99 })));
        return held;
      }, options);
      await new Promise(resolve => setTimeout(resolve, 0));
      // The control: the callback's own array really did change.
      expect(held).toHaveLength(4);
      const rows = [{ id: 0 }, { id: 1 }, { id: 2 }];
      expect(got).toEqual(method === "executeVerified" ? rows
        : { rows, rowCount: 3, rowCap: 3, truncation: probe ? "none" : "possible", truncated: !probe });
    }
  });

  // The callback supplies the client, so it can also keep the driver's own array.
  it.each(databases)("$checker: a change to the driver's array before $end never reaches the result", async ({ checker, end }) => {
    for (const method of methods) {
      const { executor, rows } = driver(checker, 3);
      const query = async (text: string | { sql: string }) => {
        if ((typeof text === "string" ? text : text.sql) === end) rows.splice(0, 3, { id: 97 }, { id: 98 }, { id: 99 });
        return executor.query(text as never);
      };
      const client = { ...executor, query } as unknown as AkumaPgClientLike;
      const got = await kai[method](reply(checker, boundFor(checker)), async run => run(client), options);
      expect(rows[0]).toEqual({ id: 97 });
      expect(Array.isArray(got) ? got : got.rows).toEqual([{ id: 0 }, { id: 1 }, { id: 2 }]);
    }
  });

  it.each(databases)("$checker: a retry returns the run that ended", async ({ checker, end }) => {
    for (const method of methods) {
      const { client, rows, broken, texts } = breaking(checker, 2, end);
      const got = await kai[method](reply(checker, boundFor(checker)), async (run) => {
        await expect(run(client)).rejects.toThrow(`${end} failed`);
        broken.end = false;
        return run(client);
      }, options);
      expect(Array.isArray(got) ? got : got.rows).toEqual(rows);
      expect(texts.filter(text => text === SQL)).toHaveLength(2);
    }
  });
});

// The caller keeps the reply while the query runs. A change to it then must not
// lift the cap that the runner checked.
describe("a reply changed while the query runs", () => {
  type Reply = { rowBound?: AkumaRowBound };
  const changes: [string, (reply: Reply) => void][] = [
    ["removed", (reply) => { delete reply.rowBound; }],
    ["cap raised", (reply) => { reply.rowBound!.cap = 4; }],
    ["cap and limit raised", (reply) => { Object.assign(reply.rowBound!, { cap: 1000, sqlLimit: 1001 }); }],
    ["probe dropped", (reply) => { Object.assign(reply.rowBound!, { cap: 4, probe: false }); }],
    ["replaced", (reply) => { reply.rowBound = { cap: 100, sqlLimit: 100, source: "query", probe: false, probeRequested: false }; }],
  ];
  const cases = ["sql_parser_pg+row_probe", "sql_parser_mysql+row_probe"].flatMap(checker =>
    ["direct", "pool", "callback"].flatMap(via => changes.map(([name, change]) => ({ checker, via, name, change }))));

  // Every driver call yields and then changes the reply before it answers.
  function delayed(checker: string, via: string, fetched: number, bound: object, change: (reply: Reply) => void) {
    const { executor, rows, texts } = driver(checker, fetched);
    const body = reply(checker, { ...bound });
    const pause = async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (body.rowBound) change(body as Reply);
    };
    const client = { ...executor, query: async (query: never) => { await pause(); return executor.query(query); } };
    const pool = async () => { await pause(); return client; };
    const target = via === "direct" ? client : via === "callback"
      ? async (run: (connection: typeof client) => Promise<unknown>) => run(await pool())
      : isMySql(checker) ? { getConnection: pool } : { connect: pool };
    return { body, rows, texts, target: target as unknown as AkumaPgClientLike };
  }

  it.each(cases)("$checker, $via, $name", async ({ checker, via, change }) => {
    const legacy = delayed(checker, via, 4, probeBound, change);
    await expect(kai.executeVerified(legacy.body, legacy.target, options)).rejects.toMatchObject({ code: "RESULT_TRUNCATED", rowCap: 3 });
    const result = delayed(checker, via, 4, probeBound, change);
    expect(await kai.executeVerifiedResult(result.body, result.target, options)).toEqual({
      rows: result.rows.slice(0, 3), rowCount: 3, rowCap: 3, truncation: "exact", truncated: true,
    });
    // The control: the reply really did change.
    for (const { body } of [legacy, result]) expect(body.rowBound).not.toEqual(probeBound);
    // One row past the statement's own limit is still refused.
    for (const method of ["executeVerified", "executeVerifiedResult"] as const) {
      const excess = delayed(checker, via, 5, probeBound, change);
      await expect(kai[method](excess.body, excess.target, options)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
      expect(excess.texts.at(-1)).not.toBe("COMMIT");
    }
  });

  it("reads each member of the bound once", async () => {
    const { executor } = driver("sql_parser_pg+row_probe", 4);
    const body = reply("sql_parser_pg+row_probe", probeBound);
    let reads = 0;
    Object.defineProperty(body, "rowBound", { get: () => (reads++ === 0 ? { ...probeBound } : undefined) });
    expect((await kai.executeVerifiedResult(body, executor, options)).truncation).toBe("exact");
    expect(reads).toBe(1);
  });
});

// Nothing is added to the SQL, bound into it or run beside it.
describe("statements", () => {
  const allowed = {
    postgres: ["BEGIN READ ONLY", "SELECT pg_catalog.set_config('statement_timeout', $1, true)",
      "SELECT pg_catalog.set_config($1, $2, true)", "COMMIT", "ROLLBACK"],
    mysql: ["SELECT VERSION()",
      "SELECT @@session.sql_mode, @@character_set_client, @@character_set_connection, @@session.max_execution_time",
      "SET TRANSACTION READ ONLY", "START TRANSACTION READ ONLY", "SET SESSION max_execution_time = 5000",
      "SET SESSION max_execution_time = 0", "ROLLBACK"],
  };
  it.each(contract.checkers)("$checker", async ({ checker, dialect, dbTxn, sessionTz, rowProbe }) => {
    const armed = { mode: "column_ast_and_rls", rlsArmed: true };
    for (const scope of dbTxn ? [{}, armed] : [{}]) {
      for (const fetched of [0, 3, 4, 5]) {
        for (const method of ["executeVerified", "executeVerifiedResult"] as const) {
          const { executor, texts } = driver(checker, fetched);
          const body = { ...reply(checker, boundFor(checker)), tenantScope: { ...receipt(checker), ...scope } as AkumaTenantScopeReceipt };
          const setting = "rlsArmed" in scope ? { rlsSetting: "app.tenant" } : {};
          await kai[method](body, executor, { ...options, ...setting }).catch(() => undefined);
          expect(texts.filter(text => text === SQL)).toHaveLength(1);
          expect(texts.filter(text => text !== SQL && !allowed[dialect as "mysql"].includes(text))).toEqual(sessionTz ? [ZONE] : []);
        }
      }
    }
    expect(rowProbe).toBe(boundFor(checker).probe);
  });
});

// One request object can serve both routes, and the legacy one refuses the member.
it("leaves execution out of a legacy query", async () => {
  const post = vi.fn().mockResolvedValue({ sql: "SELECT 1" });
  const client = new AkumaClient({ post } as unknown as HttpClient);
  const request = { dialect: "postgres", prompt: "Rows?", maxRows: 50, metricAction: "skip", execution: { rowProbe: true } } as const;
  await client.query(request);
  expect(post.mock.calls).toEqual([["/v1/akuma/query", { dialect: "postgres", prompt: "Rows?", maxRows: 50 }]]);
  expect(request.execution).toEqual({ rowProbe: true });
});

it("sends execution only when the caller sets it", async () => {
  const post = vi.fn().mockResolvedValue({ status: "abstained" });
  const client = new AkumaClient({ post } as unknown as HttpClient);
  await client.queryInteractive({ dialect: "postgres", prompt: "Rows?" });
  await client.queryInteractive({ dialect: "postgres", prompt: "Rows?", maxRows: 50, execution: { rowProbe: true } });
  expect(post.mock.calls.map(([, body]) => body)).toEqual([
    { dialect: "postgres", prompt: "Rows?" },
    { dialect: "postgres", prompt: "Rows?", maxRows: 50, execution: { rowProbe: true } },
  ]);
});
