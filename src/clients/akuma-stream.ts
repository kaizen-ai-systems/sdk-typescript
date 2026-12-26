import { KaizenError } from "../core/errors";
import type { AkumaPgClientLike, AkumaPgPoolLike, AkumaRowBound, AkumaTruncation } from "../types/akuma";

/** How long all of the cleanup after a run may take together. */
const CLEANUP_MS = 5000;

const invalid = (message: string) => new KaizenError(message, undefined, "INVALID_REQUEST");
const malformed = (message: string) => new KaizenError(message, undefined, "INVALID_RESPONSE");

/** What a number of fetched rows, at most sqlLimit, shows about the rest. */
export function truncationOf(bound: AkumaRowBound, fetched: number): Exclude<AkumaTruncation, "unknown"> {
  if (bound.probe && fetched > bound.cap) return "exact";
  if (bound.probe || fetched < bound.sqlLimit) return "none";
  return bound.sqlLimit === bound.cap ? "possible" : "limit_reached";
}

/** pg's Client and PoolClient also expose connect(), but it fails once they are
 * connected. Of the types with query(), only Pool has totalCount. */
export function isPgPool(executor: unknown): executor is AkumaPgPoolLike {
  const target = (executor ?? {}) as Partial<AkumaPgPoolLike & AkumaPgClientLike> & { totalCount?: unknown };
  return typeof target.connect === "function" &&
    (typeof target.query !== "function" || typeof target.totalCount === "number");
}

/** Starts one cleanup. The result settles as each statement given to it does, and
 * rejects once CLEANUP_MS have passed since the start, however many there are. */
export function startCleanup(): <T>(work: Promise<T>) => Promise<T> {
  const deadline = performance.now() + CLEANUP_MS;
  return <T>(work: Promise<T>) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Cleanup took too long")), Math.max(0, deadline - performance.now()));
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Sets the reply's time zone for the transaction that query runs in. */
export async function setTimezone(
  query: (text: string, values: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
  timezone: string,
): Promise<void> {
  const unsupported = () => new KaizenError("PostgreSQL does not know the time zone of this reply", undefined, "TIMEZONE_UNSUPPORTED");
  let set: unknown;
  try {
    const { rows } = await query("SELECT pg_catalog.set_config('TimeZone', $1, true)", [timezone]);
    [set] = Object.values(rows?.[0] ?? {});
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "22023") throw unsupported();
    throw error;
  }
  if (set !== timezone) throw unsupported();
}

/**
 * One streaming run: its budget, its caller's signal, its sink and its counts.
 *
 * Invariants of executeVerifiedStream:
 *  1. The runner waits for the database and for the sink only through wait, so
 *     nothing holds it past the budget or the caller's cancellation, except a
 *     sink that blocks the event loop.
 *  2. The sink gets at most bound.cap rows, in order, in one call at a time.
 *  3. A run resolves only after its transaction ended cleanly.
 *  4. After a failure of the sink, the signal, the budget or the row count, the
 *     socket is destroyed before the run rejects, and a pool drops the client.
 *     After another PostgreSQL failure the client is kept only if a ROLLBACK left
 *     it idle. MySQL keeps no connection after a failed read, because its unread
 *     rows would have to be read first.
 *  5. A run that ended before its first statement sends nothing. The connection
 *     stays open, and a pool gets it back.
 */
export class RowStream<TRow> {
  /** The connection may not be used again, whatever state it reports. */
  spoiled = false;
  fetched = 0;
  passed = 0;
  private readonly controller = new AbortController();
  private readonly deadline: number;
  private readonly stopTimer: () => void;
  private failure: { error: unknown } | undefined;
  private interrupt: ((error: unknown) => void) | undefined;
  private inSink = false;

  constructor(
    private readonly bound: AkumaRowBound, readonly batchRows: number, timeoutMs: number,
    signal: AbortSignal | undefined, private readonly onRows: (rows: TRow[], signal: AbortSignal) => void | Promise<void>,
  ) {
    this.deadline = performance.now() + timeoutMs;
    const timer = setTimeout(() => this.expire(), timeoutMs);
    const cancel = () => this.fail(signal?.reason);
    this.stopTimer = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    signal?.addEventListener("abort", cancel);
    if (signal?.aborted) cancel();
  }

  /** What is left of the budget, in whole milliseconds and at least 1. */
  get leftMs(): number {
    return Math.max(1, Math.floor(this.deadline - performance.now()));
  }

  /** Ends the run with an error, unless it has one. */
  fail(error: unknown): void {
    if (this.failure) return;
    this.failure = { error };
    this.spoiled = true;
    this.controller.abort(error);
    this.interrupt?.(error);
  }

  private expire(): void {
    this.fail(this.inSink
      ? new KaizenError("The sink did not finish within the run's timeoutMs", undefined, "STREAM_SINK_TIMEOUT")
      : new KaizenError("The run did not finish within its timeoutMs", undefined, "TIMEOUT"));
  }

  /** Throws the error of a run that ended. A sink that blocks the event loop also
   * holds the timer back, so the clock is read too. */
  check(): void {
    if (performance.now() >= this.deadline) this.expire();
    if (this.failure) throw this.failure.error;
  }

  /** Settles as work does, or rejects when the run ends first. */
  async wait<T>(work: Promise<T>): Promise<T> {
    // Not Promise.race: a race with one long-lived promise keeps every loser.
    const value = await new Promise<T>((resolve, reject) => {
      this.interrupt = reject;
      work.then(resolve, reject);
      if (this.failure) reject(this.failure.error);
    });
    this.check();
    return value;
  }

  /** Counts a batch and gives the sink its rows up to the cap. */
  async pass(batch: TRow[]): Promise<void> {
    this.fetched += batch.length;
    if (this.fetched > this.bound.sqlLimit) {
      this.fail(malformed("The database returned more rows than the verified SQL allows"));
    }
    this.check();
    const rows = batch.slice(0, this.bound.cap - this.passed);
    // The sink owns the array and can change its length.
    const delivered = rows.length;
    if (delivered === 0) return;
    this.inSink = true;
    try {
      await this.wait((async () => this.onRows(rows, this.controller.signal))());
    } catch (error) {
      this.fail(error);
      throw error;
    }
    this.inSink = false;
    this.passed += delivered;
  }

  /** Stops the timer. The signal that the sink got fires if the run failed. */
  stop(): void {
    this.stopTimer();
  }
}

export function checkColumns(fields: unknown): void {
  if (!Array.isArray(fields)) throw malformed("Query returned no result set");
  // Row objects keep only the last value of a repeated column name.
  if (new Set(fields.map((field: { name: string }) => field.name)).size !== fields.length) {
    throw malformed("Query returned duplicate column names");
  }
}

// --- PostgreSQL ---------------------------------------------------------------

interface ErrorSource {
  on(event: "error", listener: (error: unknown) => void): unknown;
  removeListener(event: "error", listener: (error: unknown) => void): unknown;
}

/** The parts of pg's Client that show and end the physical connection. */
type PgStreamClient = Omit<AkumaPgClientLike, "end"> & ErrorSource & {
  getTransactionStatus(): string | null;
  readyForQuery: boolean;
  connection: { stream: { destroy(): void } };
  end(): Promise<void>;
};

/** What the transaction of a run sets. */
interface PgSession { timezone: string | undefined; tenantId: string; rlsSetting: string | undefined }

/** Streams checked SQL through a cursor on a pg pool or client. */
export async function streamPostgres<TRow>(
  run: RowStream<TRow>, executor: unknown, sql: string, session: PgSession,
): Promise<void> {
  const pooled = isPgPool(executor);
  if (!pooled && typeof (executor as Partial<AkumaPgClientLike> | null)?.query !== "function") {
    throw invalid("Invalid PostgreSQL executor");
  }
  let client: PgStreamClient;
  if (pooled) {
    const connecting = executor.connect();
    client = await run.wait(connecting).catch((error: unknown) => {
      connecting.then(late => late.release?.(), () => undefined);
      throw error;
    }) as PgStreamClient;
  } else {
    client = executor as PgStreamClient;
  }
  try {
    const problem = pgClientProblem(client);
    if (problem) throw invalid(problem);
    run.check();
  } catch (error) {
    if (pooled) client.release?.();
    throw error;
  }
  // While the sink runs, pg reports a lost connection only with this event. It
  // would end the process if nobody listened.
  const lost = (error: unknown) => run.fail(error);
  client.on("error", lost);
  try {
    await readCursor(run, client, sql, session);
  } catch (error) {
    if (run.spoiled || !await rolledBack(client)) destroyPg(client, pooled, error);
    else if (pooled) client.release?.();
    throw error;
  } finally {
    client.removeListener("error", lost);
  }
  if (pooled) client.release?.();
}

function pgClientProblem(client: Partial<PgStreamClient> | null | undefined): string | undefined {
  if (typeof client?.query !== "function" || typeof client.end !== "function" ||
      typeof client.on !== "function" || typeof client.removeListener !== "function" ||
      typeof client.connection?.stream?.destroy !== "function") {
    return "Export needs a pg client whose socket it can close. Use pg without the native bindings.";
  }
  if (typeof client.getTransactionStatus !== "function") {
    return "Export needs pg 8.21 or later, which reports the transaction status.";
  }
  return client.readyForQuery === true && client.getTransactionStatus() === "I"
    ? undefined : "Connection must be idle before executeVerifiedStream";
}

async function readCursor<TRow>(
  run: RowStream<TRow>, client: PgStreamClient, sql: string, { timezone, tenantId, rlsSetting }: PgSession,
): Promise<void> {
  // Text without values or a name goes out in the simple protocol, so the server
  // parses it again each time, with the reply's time zone already set.
  const query = (text: string, values?: readonly unknown[]) =>
    run.wait(values ? client.query<Record<string, unknown>>(text, values) : client.query<Record<string, unknown>>(text));
  const value = async (text: string, values?: readonly unknown[]): Promise<unknown> =>
    Object.values((await query(text, values)).rows[0] ?? {})[0];

  // Asked before BEGIN, because an unknown setting would abort the transaction.
  const idle = await value("SELECT pg_catalog.current_setting('idle_in_transaction_session_timeout', true)");
  if (client.getTransactionStatus() !== "I") throw invalid("Export needs a connection in autocommit mode.");
  if (typeof idle !== "string") {
    throw invalid("Export needs a PostgreSQL server with an idle-in-transaction timeout.");
  }
  await query("BEGIN READ ONLY");
  const settings: [string, string][] = [
    ["statement_timeout", `${Math.min(run.leftMs, 60000)}ms`],
    ["idle_in_transaction_session_timeout", `${run.leftMs}ms`],
  ];
  const set = (name: string, wanted: string) => value("SELECT pg_catalog.set_config($1, $2, true)", [name, wanted]);
  for (const [name, wanted] of settings) {
    const got = await set(name, wanted);
    // The server spells a duration its own way. "0" would mean no limit.
    if (typeof got !== "string" || got === "" || got === "0") throw malformed(`The database did not accept ${name}`);
  }
  if (timezone !== undefined) await setTimezone(query, timezone);
  if (rlsSetting && await set(rlsSetting, tenantId) !== tenantId) {
    throw malformed(`The database did not accept ${rlsSetting}`);
  }
  if (await value("SELECT pg_catalog.current_setting('transaction_read_only')") !== "on" ||
      client.getTransactionStatus() !== "T") {
    throw malformed("The database did not open a read-only transaction");
  }
  await query(`DECLARE kaizen_verified NO SCROLL CURSOR WITHOUT HOLD FOR ${sql}`);
  let fetched: unknown[];
  do {
    const reply = await query(`FETCH FORWARD ${run.batchRows} FROM kaizen_verified`);
    checkColumns(reply.fields);
    fetched = reply.rows;
    await run.pass(fetched as TRow[]);
  } while (fetched.length >= run.batchRows);
  await query("CLOSE kaizen_verified");
  await query("COMMIT");
  if (client.getTransactionStatus() !== "I") {
    run.spoiled = true;
    throw malformed("The database did not end the transaction");
  }
}

/** Whether the client is idle again. */
async function rolledBack(client: PgStreamClient): Promise<boolean> {
  try {
    if (client.getTransactionStatus() !== "I") await startCleanup()(client.query("ROLLBACK"));
    return client.getTransactionStatus() === "I";
  } catch {
    return false;
  }
}

function destroyPg(client: PgStreamClient, pooled: boolean, error: unknown): void {
  try {
    // Either one marks the client as ended first, so pg reports no lost
    // connection. Alone it can wait for the server to close the socket.
    if (pooled) client.release?.(error instanceof Error ? error : true);
    else client.end().catch(() => undefined);
  } catch {
    // The run's error explains the failure. Keep it.
  }
  client.connection.stream.destroy();
}

// --- MySQL and MariaDB ----------------------------------------------------------

/** The parts of mysql2's core connection that stream rows and end the socket. */
export interface MySqlCore extends ErrorSource {
  query(options: object): MySqlCommand;
  stream: { destroy(): void };
}

interface MySqlCommand {
  on(event: "fields", listener: (fields: unknown) => void): void;
  stream(): AsyncIterable<unknown> & { on(event: "error", listener: () => void): void; destroy(): void };
}

/** The core connection of a mysql2/promise connection, if it can stream. */
export function mySqlCore(conn: unknown): MySqlCore | undefined {
  const core = (conn as { connection?: Partial<Record<"query" | "pause" | "resume" | "on" | "removeListener", unknown>> &
    { stream?: { destroy?: unknown } } } | null | undefined)?.connection;
  return [core?.query, core?.pause, core?.resume, core?.on, core?.removeListener, core?.stream?.destroy]
    .every(member => typeof member === "function") ? core as unknown as MySqlCore : undefined;
}

/** Reads checked SQL to its natural end without buffering it. After an error the
 * caller must call destroy at once: mysql2 would read on as soon as the stream is
 * let go. */
export async function streamMySqlRows<TRow>(run: RowStream<TRow>, core: MySqlCore, sql: string, destroy: () => void): Promise<void> {
  // mysql2 reports a lost connection on the connection and not on the stream.
  const lost = (error: unknown) => run.fail(error);
  core.on("error", lost);
  let stream: ReturnType<MySqlCommand["stream"]> | undefined;
  try {
    // Connection defaults can reshape rows and round large BIGINT values.
    const command = core.query({ sql, values: [], rowsAsArray: false, nestTables: false, supportBigNumbers: true });
    let fields: unknown;
    command.on("fields", (columns) => { fields = columns; });
    stream = command.stream();
    stream.on("error", () => undefined); // the iterator reports it
    const rows = stream[Symbol.asyncIterator]();
    let batch: TRow[] = [];
    let first = true;
    for (;;) {
      const { done, value } = await run.wait(rows.next());
      if (first) checkColumns(fields);
      first = false;
      if (!done) batch.push(value as TRow);
      if (done || batch.length === run.batchRows) {
        await run.pass(batch);
        batch = [];
      }
      if (done) return;
    }
  } catch (error) {
    destroy();
    stream?.destroy();
    throw error;
  } finally {
    core.removeListener("error", lost);
  }
}
