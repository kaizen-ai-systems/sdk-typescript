import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import {
  HANDLE_MAX_OFFSET, HANDLE_ROW_CAP, safeCode, safeData, safeExpiry, safeOptionId, safeRequestId, safeText, Secrets, tenantInternals,
} from "../clients/tenant";
import { KaizenAuthError, KaizenError, KaizenRateLimitError } from "../core/errors";
import { HttpClient } from "../core/http";
import { DEAD_ZONE_MS, ISSUE_MARGIN_MS, MAX_PENDING_MINTS } from "../core/tokenCache";
import type { KaiDialect, KaiNeedsClarification } from "../types/tenant";
import raw from "./tenant_handle_contract.json";
import {
  type Answer, clientOn, completed, countingPool, deferred, failure, FakeApi, KEY, mintReply, type Sent, SOURCE, SQL, watchRejections,
} from "./tenant_fixtures";

// The file is shared with the Python and Go SDKs. This suite holds it against the handle
// that shipped first: a case that fails here is a mistake in the file. "about" says how to
// read it.

watchRejections({ beforeAll, afterAll });

type Method = "ask" | "guard";
type Cut = "whole" | "interrupted" | "stalled";
type Body = Record<string, unknown>;
interface Reply {
  status?: number; headers?: Record<string, string>; body?: unknown; raw?: string; set?: Body; remove?: string[]; cut?: Cut | "each"; afterCall?: number;
}
interface Want { completed?: string; result?: Body; error?: Body & { code?: string; message?: string } }
interface Call { atMs?: number; count?: number; clarifications?: "stateless"; answers?: string; want: Want }
interface Scenario {
  name: string; methods: Method[]; cuts?: Cut[]; mint?: Reply[]; mintAlways?: Reply; operation?: Reply[]; calls: Call[];
  mints?: number; bearers?: string[]; sent?: Body[]; secrets?: string[];
}
interface ProofRow { name: string; method: Method; dialect: KaiDialect; layer: "parser" | "verify" | "proof" | "accepted"; term?: string; set?: Body; remove?: string[] }
interface Known { known: string[]; key?: string }
interface Values { known: string[]; accepted: string[]; refused: unknown[] }
interface Contract {
  values: { key: string; source: string; tenant: string; question: string; sql: string };
  constants: Record<string, number>;
  options: Record<"timeoutMs" | "tokenTtlSeconds" | "tokenCacheSize", { default: number; min: number; max: number }>;
  lifetimes: { ttlSeconds: number; refreshAtMs: number; deadAtMs: number }[];
  local: Record<string, string>;
  guardTexts: { given: string; sent: string | null }[];
  blankTenants: string[];
  replies: { mint: Body; ask: Record<"postgres" | "mysql", Body>; guard: Record<"postgres" | "mysql", Body> };
  scenarios: Scenario[];
  proof: ProofRow[];
  projection: {
    safeText: (Known & { max: number; in: unknown; out: string | null })[];
    safeRequestId: Values; safeCode: Values; safeOptionId: Values;
    safeExpiry: (Known & { in: unknown; out: string | null })[];
    safeData: (Known & { in: unknown; out: Body | null })[];
  };
}
const contract = raw as unknown as Contract;
const { values, constants } = contract;

const METHODS = ["ask", "guard"] as const;
const SHAPES = /kz[tc]_v1\.[\w-]|kz_[A-Za-z0-9]+_[\w-]{8}|Bearer [^\s"'\\]/;
const change = (good: Body, { set, remove = [] }: Pick<Reply, "set" | "remove">): Body =>
  Object.fromEntries(Object.entries({ ...good, ...set }).filter(([name]) => !remove.includes(name)));

let api: FakeApi;
beforeEach(() => { api = new FakeApi(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The body as the fake fetch gives it: whole, or its first half and then an error or nothing. */
function delivered(text: string, cut: Cut, signal: AbortSignal): BodyInit {
  if (cut === "whole") return text;
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text.slice(0, text.length / 2)));
      signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
    },
    pull(controller) { if (cut === "interrupted") controller.error(new TypeError("terminated")); },
  });
}

function answer(reply: Reply, good: Body, cut: Cut, { signal }: Sent): Answer {
  const text = reply.raw ?? JSON.stringify("body" in reply ? reply.body : change(good, reply));
  return { status: reply.status, headers: reply.headers, raw: delivered(text, reply.cut === "each" ? cut : reply.cut ?? "whole", signal) };
}

function expectOutcome(got: unknown, want: Want): void {
  if (want.completed !== undefined) {
    expect(got).toMatchObject({ status: "completed", sql: want.completed, rows: [{ id: 1 }] });
  } else if (want.result) {
    expect({ ...(got as object), answer: undefined }).toEqual({ ...want.result, answer: undefined });
  } else {
    const { code, message, ...rest } = want.error as NonNullable<Want["error"]>;
    expect(got).toBeInstanceOf(code === "AUTH_ERROR" ? KaizenAuthError : code === "RATE_LIMIT" ? KaizenRateLimitError : KaizenError);
    const error = got as KaizenError & { retryAfter?: number };
    if (message === undefined) expect(error.message).not.toBe("");
    else expect(error.message).toBe(message);
    const data = error.data && Object.keys(error.data).length > 0 ? error.data : undefined;
    expect({ status: error.status, requestId: error.requestId, retryAfter: error.retryAfter, data, code: error.code })
      .toEqual({ status: undefined, requestId: undefined, retryAfter: undefined, data: undefined, ...rest, code });
  }
}

function expectClean(got: unknown, secrets: string[] = []): void {
  const shown = (got as { status?: unknown }).status === "completed" ? { ...(got as object), rows: undefined } : got;
  for (const text of [inspect(shown, { depth: null, showHidden: true }), JSON.stringify(shown) ?? ""]) {
    for (const secret of [KEY, ...secrets]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(SHAPES);
  }
}

describe("the shared contract", () => {
  it("has the values and the constants of this SDK", () => {
    expect(values).toEqual({ key: KEY, source: SOURCE, tenant: "org_acme", question: "How many orders?", sql: SQL });
    expect(constants).toMatchObject({
      rowCap: HANDLE_ROW_CAP, maxOffset: HANDLE_MAX_OFFSET, maxPendingMints: MAX_PENDING_MINTS, deadZoneMs: DEAD_ZONE_MS, issueMarginMs: ISSUE_MARGIN_MS,
    });
    const { mint, ask, guard } = contract.replies;
    expect(mint).toEqual(mintReply("kzt_v1.token-n"));
    for (const dialect of ["postgres", "mysql"] as const) {
      expect([ask[dialect], guard[dialect]]).toEqual([completed(dialect, "ask"), completed(dialect, "guard")]);
    }
  });

  it("has the bounds of the options", () => {
    for (const [name, { min, max }] of Object.entries(contract.options)) {
      const open = (value: number) => clientOn(countingPool("postgres"), "postgres", { [name]: value }).tenant("a");
      for (const value of [min, max]) expect(open(value).tenantId).toBe("a");
      for (const value of [min - 1, max + 1]) expect(() => open(value)).toThrow(name);
    }
  });

  it.each(contract.lifetimes)("keeps a token of $ttlSeconds s as long as the file says", async ({ ttlSeconds, refreshAtMs, deadAtMs }) => {
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    const tenant = clientOn(countingPool("postgres"), "postgres", { tokenTtlSeconds: ttlSeconds }).tenant("a");
    api.mint = (_, count) => count === 1 ? { body: mintReply("kzt_v1.token-1") } : { status: 503, body: {} };
    for (const [at, mints] of [[0, 1], [refreshAtMs - 1, 1], [refreshAtMs, 2], [deadAtMs - 1, 3]]) {
      now = at;
      expect(await tenant.ask("q")).toMatchObject({ status: "completed" });
      expect(api.of("mint")).toHaveLength(mints);
    }
    now = deadAtMs;
    expect(await failure(tenant.ask("q"))).toMatchObject({ status: 503 });
  });

  it("has the texts that guard sends, and the tenants that the mint judges", async () => {
    for (const { given, sent } of contract.guardTexts) {
      const before = api.of("guard").length;
      api.guard = () => ({ status: 400, body: {} });
      const call = clientOn(countingPool("postgres"), "postgres").tenant("a").guard(given);
      if (sent === null) expect(await failure(call)).toMatchObject({ code: "INVALID_REQUEST" });
      else expect(await call).toMatchObject({ status: "rejected" });
      expect(api.of("guard").slice(before).map(({ body }) => body.sql)).toEqual(sent === null ? [] : [sent]);
    }
    api.mint = () => ({ status: 400, body: {} }); // as the API does
    for (const tenant of contract.blankTenants) {
      expect(await failure(clientOn(countingPool("postgres"), "postgres").tenant(tenant).ask("q"))).toMatchObject({ status: 400 });
      expect(api.of("mint").at(-1)?.body.tenantValue).toBe(tenant);
    }
  });
});

describe("a scenario of the contract,", () => {
  const runs = contract.scenarios.flatMap(scenario => scenario.methods.flatMap(method =>
    (scenario.cuts ?? ["whole" as const]).map(cut => ({ title: `${scenario.name} (${method}, ${cut})`, scenario, method, cut }))));

  it.each(runs)("$title", async ({ scenario, method, cut }) => {
    const { mint = [], mintAlways, operation = [], calls } = scenario;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    const ended = calls.map(() => deferred());
    const waits = deferred();

    api.mint = (sent, count) => answer(mintAlways ?? mint[count - 1] ?? {}, { ...contract.replies.mint, token: `kzt_v1.token-${count}` }, cut, sent);
    api[method] = async (sent, count) => {
      const reply = operation[count - 1] ?? {};
      const good = { ...contract.replies[method].postgres, ...(method === "guard" && { result: { sql: sent.body.sql } }) };
      if (reply.afterCall !== undefined) {
        waits.resolve();
        await ended[reply.afterCall].promise;
      }
      return answer(reply, good, cut, sent);
    };
    const pool = countingPool("postgres");
    const tenant = clientOn(pool, "postgres").tenant(values.tenant);

    let asked: KaiNeedsClarification | undefined;
    const outcomes: Promise<unknown[]>[] = [];
    const stalls = [...mint, ...operation].some(reply => reply.cut === "stalled" || (reply.cut === "each" && cut === "stalled"));
    for (const [n, { atMs = 0, count = 1, clarifications, answers }] of calls.entries()) {
      now = atMs;
      const call = () => answers !== undefined ? (asked as KaiNeedsClarification).answer(answers)
        : method === "ask" ? tenant.ask(values.question, clarifications && { clarifications }) : tenant.guard(values.sql);
      const running = Promise.all(Array.from({ length: count }, () => call().catch((error: unknown) => error))).then((got) => {
        ended[n].resolve();
        return got;
      });
      outcomes.push(running);
      if (stalls) await vi.advanceTimersByTimeAsync(30_000);
      const got = await Promise.race([running, waits.promise]);
      const last = got?.at(-1) as { status?: string } | undefined;
      if (last?.status === "needs_clarification") asked = last as KaiNeedsClarification;
    }

    let runsOfSql = 0;
    for (const [n, { count = 1, want }] of calls.entries()) {
      const got = await outcomes[n];
      expect(got).toHaveLength(count);
      for (const outcome of got) {
        expectOutcome(outcome, want);
        expectClean(outcome, scenario.secrets);
      }
      if (want.completed !== undefined) runsOfSql += count;
    }
    expect(pool.calls).toEqual(Array(runsOfSql).fill("connect"));
    if (scenario.mints !== undefined) expect(api.of("mint")).toHaveLength(scenario.mints);
    if (scenario.bearers) expect(api.of(method).map(({ bearer }) => bearer)).toEqual(scenario.bearers);
    if (scenario.sent) expect(api.of(method).map(({ body }) => body)).toEqual(scenario.sent);
  });
});

describe("a reply of the contract,", () => {
  it.each(contract.proof)("$name ($layer)", async (row) => {
    const { method, dialect, layer, term } = row;
    const wire = dialect === "postgres" ? "postgres" : "mysql";
    api[method] = () => ({ body: change(contract.replies[method][wire], row) });
    const spy = vi.spyOn(tenantInternals, "requireProof");
    const pool = countingPool(dialect);
    const tenant = clientOn(pool, dialect).tenant(values.tenant);
    const call = method === "ask" ? tenant.ask(values.question) : tenant.guard(values.sql);

    const akuma = new AkumaClient(new HttpClient({ baseUrl: "https://api.example.com", apiKey: "k" }));
    const generic = () => method === "ask" ? akuma.queryInteractive({ dialect: wire, mode: "sql-only", prompt: "q" })
      : akuma.verifyTenantSql({ sql: values.sql, dialect: wire });

    if (layer === "accepted") {
      expect(await call).toMatchObject({ status: "completed", sql: values.sql });
      expect(pool.calls).toHaveLength(1);
      return;
    }
    const error = await failure(call);
    expect(error).toMatchObject({ code: "INVALID_RESPONSE", status: undefined, data: undefined });
    expect(pool.calls).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(layer === "proof" ? 1 : 0);
    if (layer === "proof") {
      expect(error.message).toBe(`The completed reply does not match this request: ${term}`);
      expect(await generic()).toMatchObject({ status: "completed" });
    } else {
      const verify = "completed verification does not match the request";
      expect(error.message === verify).toBe(layer === "verify");
      expect(await failure(generic())).toMatchObject({ code: "INVALID_RESPONSE", message: error.message });
    }
  });
});

describe("a projection of the contract,", () => {
  const registry = ({ known, key = "" }: { known: string[]; key?: string }) => {
    const secrets = new Secrets(key);
    known.forEach(token => secrets.add(token));
    return secrets;
  };
  const { projection } = contract;

  it.each(projection.safeText)("safeText of $in", (entry) => {
    expect(safeText(entry.in, entry.max, registry(entry), "fallback")).toBe(entry.out ?? "fallback");
  });
  it.each(projection.safeExpiry)("safeExpiry of $in", (entry) => {
    expect(safeExpiry(entry.in, registry(entry))).toBe(entry.out ?? undefined);
  });
  it.each(projection.safeData)("safeData of $in", (entry) => {
    expect(safeData(entry.in, registry(entry))).toEqual(entry.out ?? undefined);
  });
  it.each([["safeRequestId", safeRequestId], ["safeCode", safeCode], ["safeOptionId", safeOptionId]] as const)("%s", (name, project) => {
    const cases = projection[name];
    for (const value of cases.accepted) expect(project(value, registry(cases)), value).toBe(value);
    for (const value of cases.refused) expect(project(value, registry(cases)), String(value)).toBeUndefined();
  });
});

it("every method runs in some scenario", () => {
  for (const method of METHODS) expect(contract.scenarios.filter(({ methods }) => methods.includes(method)).length).toBeGreaterThan(100);
});
