import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import type { HttpClient } from "../core/http";
import type { AkumaInteractiveQueryResponse, AkumaStreamExecutor, AkumaStreamResult, AkumaStreamVerifiedOptions } from "../types/akuma";
import contract from "./row_bound_contract.json";

// Fakes of pg and mysql2. sdks/stream-gates runs the same runner on real databases.
const kai = new AkumaClient({} as HttpClient);
type Row = Record<string, unknown>;
type Sink = (rows: Row[], signal: AbortSignal) => void | Promise<void>;
type Run = { batchRows?: number; onRows?: Sink } & Partial<AkumaStreamVerifiedOptions>;
const DATABASES = ["postgres", "mysql"] as const;
type DatabaseName = (typeof DATABASES)[number];

/** Takes any positive batchRows, unlike executeVerifiedStream. */
function stream(reply: AkumaInteractiveQueryResponse, executor: unknown, { batchRows = 1000, onRows = () => undefined, ...options }: Run = {}) {
  return (kai as unknown as {
    streamVerified(reply: unknown, executor: unknown, options: unknown, onRows: Sink, batchRows: number): Promise<AkumaStreamResult>;
  }).streamVerified(reply, executor, { tenantId: "acme", ...options }, onRows, batchRows);
}

function replyFor(database: DatabaseName, cap: number, limit = cap + 1) {
  const probe = limit === cap + 1;
  return {
    status: "completed", result: { sql: `SELECT n.id FROM s.n n LIMIT ${limit}` },
    tenantScope: {
      mode: "column_ast", verified: true, rlsArmed: false, scopedTables: 1, sharedReferenceTables: 0,
      checker: `sql_parser_${database === "postgres" ? "pg" : "mysql"}${probe ? "+row_probe" : ""}`,
    },
    rowBound: { cap, sqlLimit: limit, source: "injected", probe, probeRequested: true },
  } as AkumaInteractiveQueryResponse;
}

const never = () => new Promise<never>(() => undefined);

/** A connection to a server with `available` rows, whatever the SQL says. act runs
 * while a statement does and can answer it. */
class Connection {
  readonly log: string[] = [];
  read = 0;
  transaction = false;
  readyForQuery = true;
  fields = [{ name: "id" }];
  listeners = new Set<(error: unknown) => void>();
  constructor(readonly available: number, readonly act: (text: string, values?: readonly unknown[]) => unknown = () => undefined) {}

  protected take(size: number): Row[] {
    const count = Math.min(size, this.available - this.read);
    this.read += count;
    return Array.from({ length: count }, (_, i) => ({ id: this.read - count + i }));
  }
  protected async run(text: string, values?: readonly unknown[]): Promise<Row[]> {
    expect(this.log, "used after it was closed").not.toContain("destroyed");
    this.log.push(values ? `${text} ${JSON.stringify(values)}` : text);
    const answer = await this.act(text, values);
    if (text.startsWith("BEGIN") || text.startsWith("START")) this.transaction = true;
    if (text === "COMMIT" || text === "ROLLBACK") this.transaction = false;
    if (answer !== undefined) return [{ value: answer }];
    if (text.startsWith("FETCH FORWARD")) return this.take(Number(text.split(" ")[2]));
    if (text === "SELECT VERSION()") return [{ v: "8.0.46" }];
    if (text.startsWith("SELECT @@")) return [{ mode: "", client: "utf8mb4", connection: "utf8mb4", saved: 123 }];
    return text.startsWith("SELECT") ? [{ value: values?.[1] ?? "on" }] : [];
  }
  readonly stream = { destroy: () => { if (this.log.at(-1) !== "destroyed") this.log.push("destroyed"); } };
  release(error?: unknown) { this.log.push(error === undefined ? "released" : "discarded"); }
  on(_event: string, listener: (error: unknown) => void) { this.listeners.add(listener); }
  removeListener(_event: string, listener: (error: unknown) => void) { this.listeners.delete(listener); }
  get closed() { return this.log.at(-1) === "destroyed"; }
}

class PgClient extends Connection {
  readonly connection = { stream: this.stream };
  async end() { this.log.push("ended"); }
  getTransactionStatus() { return this.transaction ? "T" : "I"; }
  async query(text: string, values?: readonly unknown[]) { return { rows: await this.run(text, values), fields: this.fields }; }
}

class MySqlConnection extends Connection {
  readonly connection = {
    stream: this.stream, pause() {}, resume() {},
    on: this.on.bind(this), removeListener: this.removeListener.bind(this),
    query: ({ sql }: { sql: string }) => ({
      on: (_event: string, listener: (fields: unknown) => void) => listener(this.fields),
      stream: () => ({
        on: () => undefined, destroy: () => this.log.push("let go"),
        [Symbol.asyncIterator]: () => {
          let started: Promise<unknown> | undefined;
          return { next: async () => {
            await (started ??= this.run(sql));
            const [value] = this.take(1);
            return { done: value === undefined, value };
          } };
        },
      }),
    }),
  };
  destroy() { this.log.push("destroy"); }
  async query({ sql }: { sql: string }): Promise<[unknown, unknown]> { return [await this.run(sql), []]; }
}

const open = (database: DatabaseName, ...args: ConstructorParameters<typeof Connection>) =>
  new (database === "postgres" ? PgClient : MySqlConnection)(...args);
/** A pool with this one connection. */
const poolOf = (client: Connection) => client instanceof PgClient
  ? { connect: async () => client } : { getConnection: async () => client };
/** Whether the caller or the pool may use the connection again. */
const kept = ({ log }: Connection) => !log.includes("destroyed") && !log.includes("discarded");
const throws = (message: string) => () => { throw new Error(message); };
const during = (start: string, act: () => unknown) => (text: string) => text.startsWith(start) ? act() : undefined;

describe("a run", () => {
  // The buffered runners' contract holds for streams too.
  it.each(contract.truncation)("$name", async ({ checker, rowBound, fetched, returned, state }) => {
    const database = checker.includes("mysql") ? "mysql" : "postgres";
    const reply = { ...replyFor(database, 3), rowBound: rowBound ?? undefined } as AkumaInteractiveQueryResponse;
    if (reply.tenantScope) reply.tenantScope.checker = checker as "sql_parser_pg";
    // With more rows than an invalid case names, a runner that reads on is seen.
    for (const [batchRows, more] of [1, 7, 1000].flatMap(size => state === "invalid" ? [[size, 0], [size, 5]] : [[size, 0]])) {
      const client = open(database, fetched + more);
      const got: Row[] = [];
      const run = stream(reply, client, { batchRows, onRows: rows => void got.push(...rows) });
      if (!rowBound) {
        await expect(run).rejects.toMatchObject({ code: "INVALID_REQUEST" });
        expect(client.log).toEqual([]);
      } else if (state === "invalid") {
        await expect(run).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        expect(got.length).toBeLessThanOrEqual(rowBound.cap);
        expect(client.closed || client.log.includes("destroyed")).toBe(true);
      } else {
        expect(await run).toEqual({
          rowCount: returned, rowCap: rowBound.cap, truncation: state, truncated: state === "exact" || state === "possible",
        });
        expect(got).toEqual(Array.from({ length: returned ?? 0 }, (_, id) => ({ id })));
        expect([kept(client), client.transaction, client.listeners.size]).toEqual([true, false, 0]);
      }
    }
  });

  it.each(DATABASES)("gives the sink full batches and never an empty one: %s", async (database) => {
    for (const [available, sizes, truncation] of [[2501, [1000, 1000, 500], "exact"], [2000, [1000, 1000], "none"], [0, [], "none"]] as const) {
      const got: number[] = [];
      const result = await kai.executeVerifiedStream(replyFor(database, 2500), open(database, available) as unknown as AkumaStreamExecutor,
        { tenantId: "acme" }, rows => void got.push(rows.length));
      expect(got).toEqual(sizes);
      expect(result.truncation).toBe(truncation);
    }
  });

  // The sink owns the array that it gets.
  it.each(DATABASES)("counts what the sink got, whatever it does to its rows: %s", async (database) => {
    for (const change of [
      (rows: Row[]) => { rows.splice(0); }, (rows: Row[]) => { rows.length = 1; }, (rows: Row[]) => { rows.push({ id: -1 }, { id: -2 }); },
      async (rows: Row[]) => { await sleep(1); rows.splice(0); },
    ]) {
      for (const batchRows of [1, 2, 3, 1000]) {
        const got: unknown[] = [];
        const result = await stream(replyFor(database, 5), open(database, 6), { batchRows, onRows: (rows) => { got.push(...rows.map(({ id }) => id)); return change(rows); } });
        expect(got).toEqual([0, 1, 2, 3, 4]);
        expect(result).toEqual({ rowCount: 5, rowCap: 5, truncation: "exact", truncated: true });
      }
    }
  });

  it("has 30 seconds unless it is told otherwise", async () => {
    for (const [options, most] of [[{}, 30000], [{ timeoutMs: undefined }, 30000], [{ timeoutMs: 7000 }, 7000]] as const) {
      const client = new PgClient(3);
      await stream(replyFor("postgres", 2000), client, options);
      const [, left] = /idle_in_transaction_session_timeout","(\d+)ms"/.exec(client.log.join("\n")) ?? [];
      expect(Number(left)).toBeGreaterThan(most - 1000);
      expect(Number(left)).toBeLessThanOrEqual(most);
    }
  });

  it("sends a closed set of statements on PostgreSQL", async () => {
    const client = new PgClient(3);
    const reply = replyFor("postgres", 2000);
    Object.assign(reply.tenantScope ?? {}, { mode: "column_ast_and_rls", rlsArmed: true, checker: "sql_parser_pg+db_txn+row_probe" });
    await stream(reply, poolOf(client), { rlsSetting: "app.tenant", timeoutMs: 90000 });
    const setting = (name: string, value: unknown) => `SELECT pg_catalog.set_config($1, $2, true) ${JSON.stringify([name, value])}`;
    const idle = client.log.find(text => text.includes("session_timeout\",")) ?? "";
    expect(Number(/"(\d+)ms"/.exec(idle)?.[1])).toBeGreaterThan(89000);
    expect(client.log).toEqual([
      "SELECT pg_catalog.current_setting('idle_in_transaction_session_timeout', true)", "BEGIN READ ONLY",
      setting("statement_timeout", "60000ms"), idle, setting("app.tenant", "acme"),
      "SELECT pg_catalog.current_setting('transaction_read_only')",
      `DECLARE kaizen_verified NO SCROLL CURSOR WITHOUT HOLD FOR ${reply.result?.sql}`,
      "FETCH FORWARD 1000 FROM kaizen_verified", "CLOSE kaizen_verified", "COMMIT", "released",
    ]);
  });

  describe("in the reply's time zone", () => {
    const zone = "America/Chicago";
    const ZONE = "SELECT pg_catalog.set_config('TimeZone', $1, true)";
    const hash = "ab".repeat(32);
    const zoned = (reporting: object = {}) => ({
      ...replyFor("postgres", 2000),
      tenantScope: { mode: "column_ast_and_rls", verified: true, rlsArmed: true, scopedTables: 1, sharedReferenceTables: 0, checker: "sql_parser_pg+db_txn+session_tz+row_probe" },
      reporting: { verified: true, checker: "reporting_ast_pg", timezone: zone, rules: { requiredFilters: 0, enumColumns: 0, unitColumns: 0, measures: [] }, ...reporting },
    }) as AkumaInteractiveQueryResponse;
    const answers = (answer: () => unknown) => (text: string, values?: readonly unknown[]) => text === ZONE ? answer() ?? values?.[0] : undefined;
    const rlsSetting = "app.tenant";

    it("sets it after the limits and before RLS and the cursor", async () => {
      const client = new PgClient(3, answers(() => undefined));
      expect((await stream(zoned(), poolOf(client), { rlsSetting, expectedTimezone: zone })).rowCount).toBe(3);
      const at = (part: string) => client.log.findIndex(text => text.includes(part));
      const order = [at("BEGIN"), at('["statement_timeout"'), at('["idle_in_transaction_session_timeout"'), at(ZONE), at('["app.tenant"'), at("DECLARE")];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order[0]).toBeGreaterThan(-1);
      expect(client.log[order[3]]).toBe(`${ZONE} ["${zone}"]`);
      const plain = new PgClient(3);
      await stream(replyFor("postgres", 2000), plain);
      expect(plain.log.join()).not.toContain("TimeZone");
    });

    it("stops when PostgreSQL does not set it", async () => {
      for (const answer of [() => "UTC", () => { throw Object.assign(new Error("invalid value"), { code: "22023" }); }]) {
        const client = new PgClient(3, answers(answer));
        const onRows = vi.fn();
        await expect(stream(zoned(), poolOf(client), { rlsSetting, onRows })).rejects.toMatchObject({ code: "TIMEZONE_UNSUPPORTED" });
        expect(onRows).not.toHaveBeenCalled();
        expect(client.log.slice(-2)).toEqual(["ROLLBACK", "released"]);
        expect(client.log.join()).not.toContain("DECLARE");
      }
    });

    it("runs only the zone and the contract that the caller expects", async () => {
      const contracted = zoned({ contractHash: hash, contractRevision: 2 });
      for (const [reply, options, code] of [
        [zoned(), { expectedTimezone: "UTC" }, "TIMEZONE_MISMATCH"],
        [replyFor("postgres", 2000), { expectedTimezone: zone }, "TIMEZONE_MISMATCH"],
        [zoned(), { expectedReportingContractHash: hash }, "REPORTING_CONTRACT_MISMATCH"],
        [contracted, { expectedReportingContractHash: "cd".repeat(32) }, "REPORTING_CONTRACT_MISMATCH"],
        [{ ...contracted, reporting: undefined }, {}, "INVALID_REQUEST"],
      ] as const) {
        const client = new PgClient(3);
        await expect(stream(reply, client, { rlsSetting, ...options })).rejects.toMatchObject({ code });
        expect(client.log).toEqual([]);
      }
      const client = new PgClient(3, answers(() => undefined));
      expect((await stream(contracted, client, { rlsSetting, expectedTimezone: zone, expectedReportingContractHash: hash })).rowCount).toBe(3);
    });
  });

  it("sends a closed set of statements on MySQL", async () => {
    const client = new MySqlConnection(3);
    const reply = replyFor("mysql", 2000);
    await stream(reply, poolOf(client));
    expect(client.log).toEqual([
      "SELECT VERSION()", "SELECT @@session.sql_mode, @@character_set_client, @@character_set_connection, @@session.max_execution_time",
      "SET TRANSACTION READ ONLY", "START TRANSACTION READ ONLY", "SET SESSION max_execution_time = 123", reply.result?.sql,
      "ROLLBACK", "SET SESSION max_execution_time = 123", "released",
    ]);
  });

  it.each(DATABASES)("reads the next batch only when the sink is done: %s", async (database) => {
    const client = open(database, 5000);
    let batches = 0;
    await stream(replyFor(database, 4999), client, { onRows: async () => {
      batches++;
      await sleep(2);
      expect(client.read).toBe(batches * 1000);
    } });
    expect(batches).toBe(5);
  });
});

describe("refused before any statement", () => {
  it.each(DATABASES)("options: %s", async (database) => {
    const client = open(database, 3);
    const run = (options: Row, onRows: unknown = () => undefined, reply: unknown = replyFor(database, 2000)) =>
      kai.executeVerifiedStream(reply as AkumaInteractiveQueryResponse, client as unknown as AkumaStreamExecutor,
        { tenantId: "acme", ...options }, onRows as Sink);
    for (const options of [{ batchRows: 99 }, { batchRows: 5001 }, { batchRows: 100.5 }, { batchRows: null }, { timeoutMs: 0 }, { timeoutMs: 300001 }, { tenantId: "" }]) {
      await expect(run(options)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    await expect(run({}, null)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(run({}, undefined, { ...replyFor(database, 2000, 2000), rowBound: undefined })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(client.log).toEqual([]);
    for (const options of [{ batchRows: 100 }, { batchRows: 5000 }, { timeoutMs: 300000 }]) expect((await run(options)).rowCap).toBe(2000);
  });

  it.each(DATABASES)("a signal that has fired: %s", async (database) => {
    const reason = new Error("enough");
    const signal = AbortSignal.abort(reason);
    const client = open(database, 3), acquire = vi.fn(async () => client);
    const onRows = vi.fn();
    await expect(stream(replyFor(database, 2000), client, { signal, onRows })).rejects.toBe(reason);
    await expect(stream(replyFor(database, 2000), { [database === "postgres" ? "connect" : "getConnection"]: acquire }, { signal, onRows })).rejects.toBe(reason);
    expect([client.log, acquire.mock.calls, onRows.mock.calls]).toEqual([[], [], []]);
    // The caller goes on with the connection.
    expect((await stream(replyFor(database, 2000), client)).rowCount).toBe(3);

    // The signal fires just after the pool has given its connection away.
    for (let steps = 0; steps < 20; steps++) {
      const controller = new AbortController();
      const sent: boolean[] = [];
      const pooled = open(database, 3, () => { sent.push(controller.signal.aborted); });
      const late = async () => {
        void (async () => { for (let i = 0; i < steps; i++) await null; controller.abort(reason); })();
        return pooled;
      };
      await expect(stream(replyFor(database, 2000), { [database === "postgres" ? "connect" : "getConnection"]: late }, { signal: controller.signal, onRows })).rejects.toBe(reason);
      if (sent.length === 0) expect(pooled.log).toEqual(["released"]);
      else expect(sent[0], `${steps} steps`).toBe(false);
    }
    expect(onRows).not.toHaveBeenCalled();
  });

  it("executors that cannot stream", async () => {
    const pg = new PgClient(3), mysql = new MySqlConnection(3);
    const without = (client: object, ...names: string[]) => new Proxy(client, {
      get: (target, name) => names.includes(String(name)) ? undefined : Reflect.get(target, name),
    });
    const functions = "Export needs a pool or a client, not a function executor.";
    const socket = "Export needs a pg client whose socket it can close. Use pg without the native bindings.";
    const cannot = "This MySQL driver cannot stream. Export needs mysql2 with row streaming.";
    for (const [database, executor, message] of [
      ["postgres", async (tx: (client: unknown) => unknown) => tx(pg), functions], ["mysql", async (tx: (client: unknown) => unknown) => tx(mysql), functions],
      ["postgres", { query: pg.query.bind(pg) }, socket], ["postgres", without(pg, "connection"), socket], ["postgres", without(pg, "end"), socket],
      ["postgres", without(pg, "getTransactionStatus"), "Export needs pg 8.21 or later, which reports the transaction status."],
      ["mysql", { query: mysql.query.bind(mysql), destroy() {} }, cannot], ["mysql", { getConnection: async () => without(mysql, "connection") }, cannot],
    ] as const) await expect(stream(replyFor(database, 2000), executor), message).rejects.toMatchObject({ code: "INVALID_REQUEST", message });
    expect([...pg.log, ...mysql.log]).toEqual(["released"]);
  });

  it("a PostgreSQL client that is not idle", async () => {
    for (const state of [{ transaction: true }, { readyForQuery: false }]) {
      const client = new PgClient(3);
      Object.assign(client, state);
      await expect(stream(replyFor("postgres", 2000), client)).rejects.toMatchObject({ message: "Connection must be idle before executeVerifiedStream" });
      expect(client.log).toEqual([]);
    }
  });

  it("a server without the idle timeout, and a client that begins transactions", async () => {
    const old = new PgClient(3, during("SELECT pg_catalog.current_setting('idle", () => null));
    await expect(stream(replyFor("postgres", 2000), poolOf(old))).rejects.toMatchObject({ message: "Export needs a PostgreSQL server with an idle-in-transaction timeout." });
    expect(old.log.slice(1)).toEqual(["released"]);
    const implicit: PgClient = new PgClient(3, during("SELECT pg_catalog.current_setting('idle", () => { implicit.transaction = true; }));
    await expect(stream(replyFor("postgres", 2000), poolOf(implicit))).rejects.toMatchObject({ message: "Export needs a connection in autocommit mode." });
    expect(implicit.log.slice(1)).toEqual(["ROLLBACK", "released"]);
  });
});

describe("a failure", () => {
  it("of the setup never sends the query", async () => {
    for (const act of [
      (_text: string, values?: readonly unknown[]) => values?.[0] === "statement_timeout" ? "0" : undefined,
      (_text: string, values?: readonly unknown[]) => values?.[0] === "idle_in_transaction_session_timeout" ? "" : undefined,
      (_text: string, values?: readonly unknown[]) => values?.[0] === "app.tenant" ? "other" : undefined,
      during("SELECT pg_catalog.current_setting('transaction_read_only", () => "off"),
    ]) {
      const client = new PgClient(3, act);
      await expect(stream(replyFor("postgres", 2000), poolOf(client), { rlsSetting: "app.tenant" })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
      expect(client.log.slice(-2)).toEqual(["ROLLBACK", "released"]);
      expect(client.log.some(text => text.startsWith("DECLARE"))).toBe(false);
    }
    for (const start of ["BEGIN", "SELECT pg_catalog.set_config", "SELECT pg_catalog.current_setting('transaction_read"]) {
      const client = new PgClient(3, during(start, throws("refused")));
      await expect(stream(replyFor("postgres", 2000), poolOf(client))).rejects.toThrow("refused");
      expect(client.log.filter(text => !/^ROLLBACK$|^released$/.test(text)).at(-1)?.startsWith(start)).toBe(true);
      expect([kept(client), client.transaction]).toEqual([true, false]);
    }
  });

  it.each(DATABASES)("of the sink closes the connection and reads no more: %s", async (database) => {
    for (const onRows of [throws("full"), async () => throws("full")()]) {
      for (const executor of [(client: Connection) => client, poolOf]) {
        const client = open(database, 5000);
        await expect(stream(replyFor(database, 4999), executor(client), { onRows })).rejects.toThrow("full");
        expect(client.log).toContain("destroyed");
        expect(client.log).not.toContain("ROLLBACK");
        expect(client.log).not.toContain("released");
        expect(client.read).toBe(1000);
      }
    }
  });

  it("of the server keeps a PostgreSQL client only after a ROLLBACK", async () => {
    const client = new PgClient(3, during("FETCH", throws("division by zero")));
    await expect(stream(replyFor("postgres", 2000), poolOf(client))).rejects.toThrow("division by zero");
    expect(client.log.slice(-2)).toEqual(["ROLLBACK", "released"]);
    const broken = new PgClient(3, text => /^FETCH|^ROLLBACK/.test(text) ? throws(text)() : undefined);
    await expect(stream(replyFor("postgres", 2000), poolOf(broken))).rejects.toThrow("FETCH");
    expect(broken.log.slice(-2)).toEqual(["discarded", "destroyed"]);
    const mysql = new MySqlConnection(3, during("SELECT n.", throws("division by zero")));
    await expect(stream(replyFor("mysql", 2000), poolOf(mysql))).rejects.toThrow("division by zero");
    // The runner closes the socket before it lets go of the unread result.
    expect(mysql.log.slice(-3)).toEqual(["destroy", "destroyed", "let go"]);
  });

  it.each(DATABASES)("of the last statement gives no result: %s", async (database) => {
    const client = open(database, 3, during(database === "postgres" ? "COMMIT" : "ROLLBACK", throws("lost")));
    let rows = 0;
    await expect(stream(replyFor(database, 2000), poolOf(client), { onRows: batch => { rows += batch.length; } })).rejects.toThrow("lost");
    expect(rows).toBe(3);
    if (database === "mysql") expect(kept(client)).toBe(false);
  });

  it.each(DATABASES)("of the columns: %s", async (database) => {
    const client = Object.assign(open(database, 3), { fields: [{ name: "id" }, { name: "id" }] });
    await expect(stream(replyFor(database, 2000), client, { onRows: throws("ran") })).rejects.toMatchObject({ message: "Query returned duplicate column names" });
  });
});

describe("the end of the budget and of the caller's signal", () => {
  it.each(DATABASES)("ends a sink that never settles: %s", async (database) => {
    const client = open(database, 3);
    let seen: AbortSignal | undefined;
    const run = stream(replyFor(database, 2000), poolOf(client), { timeoutMs: 30, onRows: (_rows, signal) => { seen = signal; return never(); } });
    await expect(run).rejects.toMatchObject({ code: "STREAM_SINK_TIMEOUT" });
    expect([seen?.aborted, (seen?.reason as { code?: string }).code, kept(client)]).toEqual([true, "STREAM_SINK_TIMEOUT", false]);

    const controller = new AbortController(), reason = new Error("enough"), second = open(database, 3);
    const cancelled = stream(replyFor(database, 2000), poolOf(second), { signal: controller.signal, onRows: () => { controller.abort(reason); return never(); } });
    await expect(cancelled).rejects.toBe(reason);
    expect(kept(second)).toBe(false);
  });

  // The runner's own timers cannot fire while a sink holds the event loop (N-E7).
  it.each(DATABASES)("is noticed as soon as a blocking sink returns: %s", async (database) => {
    const client = open(database, 5000);
    let calls = 0;
    await expect(stream(replyFor(database, 4999), client, { timeoutMs: 20, onRows: () => {
      calls++;
      for (const end = performance.now() + 40; performance.now() < end;);
    } })).rejects.toMatchObject({ code: "STREAM_SINK_TIMEOUT" });
    expect([calls, kept(client)]).toEqual([1, false]);
  });

  it("ends every statement that does not", async () => {
    for (const [database, texts] of [
      ["postgres", ["SELECT", "BEGIN", "DECLARE", "FETCH", "CLOSE", "COMMIT"]], ["mysql", ["SELECT V", "SET TRANSACTION", "START", "SET SESSION", "SELECT n."]],
    ] as const) {
      for (const text of texts) {
        const client = open(database, 3, during(text, never));
        await expect(stream(replyFor(database, 2000), poolOf(client), { timeoutMs: 20 }), text).rejects.toMatchObject({ code: "TIMEOUT" });
        expect(kept(client), text).toBe(false);
      }
    }
  });

  it("gives a late connection back to its pool", async () => {
    for (const database of DATABASES) {
      const client = open(database, 3);
      const late = () => sleep(40).then(() => client);
      await expect(stream(replyFor(database, 2000), { connect: late, getConnection: late, [database === "postgres" ? "getConnection" : "connect"]: undefined }, { timeoutMs: 10 }))
        .rejects.toMatchObject({ code: "TIMEOUT" });
      await sleep(50);
      expect(client.log).toEqual(["released"]);
    }
  });

  it("limits the cleanup", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const client = new PgClient(3, text => text.startsWith("FETCH") ? throws("division by zero")() : text === "ROLLBACK" ? never() : undefined);
      const run = expect(stream(replyFor("postgres", 2000), poolOf(client))).rejects.toThrow("division by zero");
      await vi.advanceTimersByTimeAsync(5000);
      await run;
      expect(kept(client)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("limits both statements of a MySQL cleanup together", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      for (const [rollback, restore] of [[3000, Infinity], [Infinity, 0], [4999, 2]]) {
        const lasts = (ms: number) => ms === Infinity ? never() : new Promise<void>(done => setTimeout(done, ms));
        const connection: Connection = open("mysql", 3, text => text === "ROLLBACK" ? lasts(rollback)
          : text.startsWith("SET SESSION") && connection.log.includes("ROLLBACK") ? lasts(restore) : undefined);
        let settled = false;
        const run = expect(stream(replyFor("mysql", 2000), poolOf(connection)).finally(() => { settled = true; }))
          .rejects.toThrow("Cleanup took too long");
        await vi.advanceTimersByTimeAsync(4990);
        expect([settled, kept(connection)]).toEqual([false, true]);
        await vi.advanceTimersByTimeAsync(20);
        expect([settled, kept(connection)]).toEqual([true, false]);
        await run;
        expect(connection.log.filter(text => text === "SET SESSION max_execution_time = 123")).toHaveLength(rollback === Infinity ? 1 : 2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(DATABASES)("a connection that is lost while the sink runs: %s", async (database) => {
    const client = open(database, 3), lost = new Error("reset");
    await expect(stream(replyFor(database, 2000), poolOf(client), { onRows: () => {
      for (const listener of client.listeners) listener(lost);
      return never();
    } })).rejects.toBe(lost);
    expect([kept(client), client.listeners.size]).toEqual([false, 0]);
  });
});
