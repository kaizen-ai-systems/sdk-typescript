import { vi } from "vitest";
import { KaizenClient } from "../client";
import type { KaizenConfig } from "../core/config";
import type { KaiDatabase, KaiDialect } from "../types/tenant";

export const SOURCE = "3f0c2f5e-8f0a-4c56-9a64-1f6f0f7a2b11";
export const KEY = "kz_mint_0000000000000000";
export const SQL = "SELECT id FROM app.orders WHERE org_id = 'org_acme' LIMIT 1000";

export interface Deferred<T> { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void }

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Lets every promise that can settle now settle. It waits for no time to pass. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
}

export interface Sent {
  route: "mint" | "ask" | "guard";
  url: string;
  bearer: string;
  body: Record<string, unknown>;
  text: string;
  signal: AbortSignal;
}
/** raw replaces the JSON of body. redirected marks a reply that fetch got by following a redirect. */
export interface Answer { status?: number; body?: unknown; raw?: BodyInit; headers?: Record<string, string>; redirected?: boolean }
type Handler = (sent: Sent, count: number) => Answer | Promise<Answer>;

/** A Kaizen API behind the global fetch. Each route can be replaced. */
export class FakeApi {
  readonly sent: Sent[] = [];
  mint: Handler = (_, count) => ({ body: mintReply(`kzt_v1.token-${count}`) });
  ask: Handler = () => ({ body: completed("postgres", "ask") });
  guard: Handler = ({ body }) => ({ body: completed(body.dialect as KaiDialect, "guard", { result: { sql: body.sql } }) });

  constructor() {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => this.fetch(url, init));
  }

  of(route: Sent["route"]): Sent[] {
    return this.sent.filter(sent => sent.route === route);
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    const route = url.endsWith("/tenant-tokens") ? "mint" : url.endsWith("/queries/verify") ? "guard" : "ask";
    const text = init.body as string;
    const sent: Sent = {
      route, url, text, body: JSON.parse(text), signal: init.signal as AbortSignal,
      bearer: (init.headers as Record<string, string>).Authorization.replace("Bearer ", ""),
    };
    this.sent.push(sent);
    const { status = 200, body, raw = JSON.stringify(body), headers, redirected = false } = await this[route](sent, this.of(route).length);
    // The constructor takes 200 to 599. A server can send more, and a hidden redirect has the status 0.
    const allowed = status >= 200 && status <= 599;
    const response = new Response([204, 205, 304].includes(status) ? null : raw, { status: allowed ? status : 200, headers });
    return Object.defineProperties(response, { redirected: { value: redirected }, ...(!allowed && { status: { value: status } }) });
  }
}

export function mintReply(token: string, more: Record<string, unknown> = {}): Record<string, unknown> {
  return { token, expiresAt: "2027-01-01T00:00:00Z", policyRevision: 1, mode: "column_scope", sourceId: SOURCE, ...more };
}

export function summary(more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1, detail: "full", complete: true, text: "Reads app.orders.", reads: [], filters: [], grouping: [], units: [],
    sort: [], structure: { repeatedTables: [] }, unlisted: { kinds: [] }, ...more,
  };
}

export const scope = (dialect: KaiDialect, more: Record<string, unknown> = {}) => ({
  mode: "column_ast", verified: true, scopedTables: 1, sharedReferenceTables: 0, rlsArmed: false,
  checker: dialect === "postgres" ? "sql_parser_pg" : "sql_parser_mysql", ...more,
});

export const bound = (method: "ask" | "guard", more: Record<string, unknown> = {}) => ({
  cap: 1000, sqlLimit: 1000, source: method === "ask" ? "injected" : "saved", probe: false, probeRequested: false, ...more,
});

/** A reply that passes the proof check. */
export function completed(dialect: KaiDialect, method: "ask" | "guard", more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "completed", result: { sql: SQL }, tenantScope: scope(dialect), rowBound: bound(method), scopeSummary: summary(), ...more,
  };
}

export function clarification(more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "needs_clarification",
    clarification: {
      kind: "tenant_stateless", clarificationToken: "kzc_v1.payload.signature", question: "Which date?",
      options: [
        { id: "o1", label: "Created", ref: { kind: "column", table: "app.orders", column: "created_at" } },
        { id: "o2", label: "Paid", ref: { kind: "column", table: "app.orders", column: "paid_at" } },
      ],
      expiresAt: "2027-01-01T00:00:00Z", ...more,
    },
  };
}

/** A pool that has exactly the members tenant() checks, and records every call. */
export interface CountingPool {
  db: KaiDatabase;
  /** The calls of the pool itself, by name. */
  calls: string[];
  /** The statements and the other calls of its connections. */
  log: string[];
  rows: Record<string, unknown>[];
  /** Called for every statement, before it is answered. */
  onQuery?: (sql: string) => unknown;
  /** Replaces the connection that a checkout gives. */
  connection?: () => unknown;
}

export function countingPool(dialect: KaiDialect): CountingPool {
  const pool: CountingPool = { db: undefined as unknown as KaiDatabase, calls: [], log: [], rows: [{ id: 1 }] };
  const count = (name: string, answer?: () => unknown) => (...args: unknown[]) => {
    pool.calls.push(name);
    return answer?.() ?? args.length;
  };
  const fields = [{ name: "id" }];
  if (dialect === "postgres") {
    const client = {
      async query(sql: string) {
        pool.log.push(sql);
        await pool.onQuery?.(sql);
        return sql.startsWith("SELECT id") ? { rows: pool.rows, fields } : { rows: [], fields: [] };
      },
      release(error?: unknown) { pool.log.push(error ? "release(error)" : "release"); },
    };
    pool.db = {
      connect: count("connect", async () => (pool.connection ?? (() => client))()), query: count("query"), end: count("end"),
      totalCount: 0, idleCount: 0, waitingCount: 0,
    } as unknown as KaiDatabase;
    return pool;
  }
  const connection = {
    async query({ sql }: { sql: string }) {
      pool.log.push(sql);
      await pool.onQuery?.(sql);
      if (sql === "SELECT VERSION()") return [[{ v: "8.0.40" }], [{ name: "v" }]];
      if (sql.startsWith("SELECT @@")) return [[{ a: "", b: "utf8mb4", c: "utf8mb4", d: "0" }], fields];
      return sql.startsWith("SELECT id") ? [pool.rows, fields] : [{}, undefined];
    },
    release() { pool.log.push("release"); },
    destroy() { pool.log.push("destroy"); },
  };
  pool.db = {
    getConnection: count("getConnection", async () => (pool.connection ?? (() => connection))()),
    query: count("query"), execute: count("execute"), end: count("end"),
    pool: { getConnection: () => undefined, promise: () => undefined, config: { connectionConfig: {} } },
  } as unknown as KaiDatabase;
  return pool;
}

export function clientOn(pool: CountingPool, dialect: KaiDialect, more: KaizenConfig = {}): KaizenClient {
  return new KaizenClient({ baseUrl: "https://api.example.com", apiKey: KEY, sourceId: SOURCE, dialect, db: pool.db, ...more });
}

/** The error of a call that must fail. */
export async function failure(call: Promise<unknown> | (() => unknown)): Promise<Error & Record<string, unknown>> {
  try {
    const value = await (typeof call === "function" ? call() : call);
    throw Object.assign(new Error(`expected a failure, got ${JSON.stringify(value)}`), { unexpected: true });
  } catch (error) {
    if ((error as { unexpected?: boolean }).unexpected) throw error;
    return error as Error & Record<string, unknown>;
  }
}

/** Fails the suite when a rejected promise had no handler. */
export function watchRejections(hooks: { beforeAll(run: () => void): void; afterAll(run: () => Promise<void>): void }): void {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => { seen.push(reason); };
  hooks.beforeAll(() => { process.on("unhandledRejection", listener); });
  hooks.afterAll(async () => {
    await new Promise(resolve => setImmediate(resolve));
    process.off("unhandledRejection", listener);
    if (seen.length > 0) throw new Error(`unhandled rejections: ${seen.map(String).join(", ")}`);
  });
}
