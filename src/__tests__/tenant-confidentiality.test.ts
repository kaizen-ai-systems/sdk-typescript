import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  safeCode, safeData, safeExpiry, safeOptionId, safeRequestId, safeRetryAfter, safeText, Secrets, tenantInternals,
} from "../clients/tenant";
import { KaizenError, KaizenRateLimitError } from "../core/errors";
import type { KaiNeedsClarification } from "../types/tenant";
import {
  type Answer, clarification, clientOn, completed, countingPool, deferred, failure, FakeApi, KEY, mintReply, type Sent, SQL, summary,
  watchRejections,
} from "./tenant_fixtures";

watchRejections({ beforeAll, afterAll });

const FOREIGN = "kzt_v1.Zm9yZWlnbg.c2lnbmF0dXJl";
const CLARIFICATION = "kzc_v1.Y2xhcmlmeQ.c2lnbmF0dXJl";
const CANARY = "tokCANARY0123456789abcdef"; // no credential shape
const SHORT = "tok7abc";
const SHAPES = /kz[tc]_v1\.[\w-]|kz_[A-Za-z0-9]+_[\w-]{8}|Bearer [^\s"'\\]/;

let api: FakeApi;
beforeEach(() => { api = new FakeApi(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Every own property, the hidden ones included, as text. */
function everything(value: unknown, seen = new Set<unknown>()): string {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return `${String(value)}\n`;
  if (seen.has(value)) return "";
  seen.add(value);
  return Reflect.ownKeys(value).map(name => `${String(name)}\n${everything((value as Record<PropertyKey, unknown>)[name], seen)}`).join("");
}

function expectClean(value: unknown, more: string[] = []): void {
  // The rows are the caller's own data.
  const shown = (value as { status?: string }).status === "completed" ? { ...(value as object), rows: undefined } : value;
  for (const text of [inspect(shown, { depth: null, showHidden: true }), JSON.stringify(shown) ?? "", everything(shown)]) {
    for (const secret of [KEY, FOREIGN, CLARIFICATION, CANARY, SHORT, "kzt_v1.token-", ...more]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(SHAPES);
  }
  if (value instanceof Error) expect(value).not.toHaveProperty("cause");
}

function setup() {
  const pool = countingPool("postgres");
  const tenant = clientOn(pool, "postgres").tenant("org_acme");
  const call = (method: "ask" | "guard") =>
    method === "ask" ? tenant.ask("q", { clarifications: "stateless" }) : tenant.guard(SQL);
  return { pool, call };
}
const outcome = (call: Promise<unknown>) => call.catch((error: unknown) => error);

describe("an API that echoes credentials everywhere", () => {
  const nest = (depth: number, value: unknown): unknown => depth === 0 ? value : { nested: nest(depth - 1, value) };
  const echo = ({ bearer }: Sent) => `x ${bearer} Bearer ${bearer} ${FOREIGN} ${CLARIFICATION} y`;
  const body = (sent: Sent) => ({
    error: echo(sent), code: echo(sent), message: echo(sent), [sent.bearer]: 1, [echo(sent)]: echo(sent), list: [echo(sent), sent.bearer],
    three: nest(3, echo(sent)), ten: nest(10, echo(sent)),
  });
  const headers = (sent: Sent) => ({ "X-Request-ID": sent.bearer, "Retry-After": sent.bearer });
  const statuses = [400, 401, 403, 404, 409, 422, 429, 500, 503];

  it.each((["mint", "ask", "guard"] as const).flatMap(route => statuses.map(status => [route, status] as const)))(
    "on %s with status %i", async (route, status) => {
      api[route] = sent => ({ status, body: body(sent), headers: headers(sent) });
      const { pool, call } = setup();
      const result = await outcome(call(route === "guard" ? "guard" : "ask"));
      expect(api.of(route).length).toBeGreaterThan(0);
      expectClean(result);
      expect((result as { message: string }).message).toBe(route === "mint"
        ? `Minting a tenant token failed with HTTP status ${status}.` : "x [redacted] [redacted] [redacted] [redacted] y");
      if (route === "mint") expect((result as KaizenError).data).toBeUndefined();
      expect(pool.calls).toEqual([]);
    });

  const marked = "x [redacted] [redacted] [redacted] [redacted] y";
  const options = (first: object) => [
    { id: "o1", label: "Created", ref: { kind: "table", table: "app.orders" }, ...first },
    { id: "o2", label: "Paid", ref: { kind: "table", table: "app.orders" } },
  ];
  const refused = (message: string) => ({ code: "INVALID_RESPONSE", message, data: undefined });
  const replies: [string, (sent: Sent) => Record<string, unknown>, object][] = [
    ["result.error", sent => ({ status: "rejected", result: { error: echo(sent) } }), { status: "rejected", httpStatus: 200, message: marked }],
    ["the code of an abstention", sent => ({ status: "abstained", code: echo(sent) }),
      refused("The API sent a reply that this version of the SDK does not know")],
    ["the question and a label", sent => clarification({
      question: echo(sent), clarificationToken: CLARIFICATION, options: options({ label: echo(sent), description: echo(sent) }),
    }), { status: "needs_clarification", question: marked, options: [{ id: "o1", label: marked }, { id: "o2", label: "Paid" }] }],
    ["an option id", sent => clarification({ clarificationToken: CLARIFICATION, options: options({ id: sent.bearer }) }),
      refused("The clarification reply does not match this request: option id")],
    ["the expiry of a clarification", sent => clarification({ clarificationToken: CLARIFICATION, expiresAt: echo(sent) }),
      refused("The clarification reply does not match this request: expiry")],
    ["result.sql", ({ bearer }) => completed("postgres", "ask", { result: { sql: `SELECT id FROM t WHERE a = '${bearer}'` } }),
      refused("The completed reply does not match this request: sql")],
    ["a text of scopeSummary", sent => completed("postgres", "ask", { scopeSummary: summary({ text: echo(sent) }) }),
      refused("The completed reply does not match this request: scope summary")],
    ["a nested name of scopeSummary", ({ bearer }) => completed("postgres", "ask", { scopeSummary: summary({ reads: [{ a: { [bearer]: 1 } }] }) }),
      refused("The completed reply does not match this request: scope summary")],
    ["a reply that the parser refuses", sent => ({ ...body(sent), status: "completed", result: { sql: echo(sent) }, tenantScope: echo(sent) }),
      refused("invalid interactive tenantScope")],
    ["an unknown status", sent => ({ ...body(sent), status: echo(sent), code: "" }),
      refused("The API sent a reply that this version of the SDK does not know")],
  ];
  it.each(replies)("in %s", async (_, reply, expected) => {
    api.ask = sent => ({ body: reply(sent), headers: headers(sent) });
    const { pool, call } = setup();
    const result = await outcome(call("ask"));
    expect(result).toMatchObject(expected);
    expectClean(result);
    expect(pool.calls).toEqual([]);
  });

  it("in every member of a mint reply that is refused", async () => {
    for (const wrong of [{ mode: "x" }, { sourceId: "x" }, { expiresAt: "x" }, { token: undefined }, { token: CANARY }, { policyRevision: 0 }]) {
      api.mint = sent => ({ body: { ...mintReply(FOREIGN), ...body(sent), ...wrong } });
      const error = await failure(setup().call("ask"));
      expect(error).toMatchObject({ code: "INVALID_RESPONSE", data: undefined });
      expectClean(error);
    }
  });

  it("in the summary of a verified statement", async () => {
    api.guard = ({ bearer }) => ({ body: completed("postgres", "guard", { scopeSummary: summary({ text: bearer }) }) });
    const { pool, call } = setup();
    const error = await failure(call("guard"));
    expect(error.message).toBe("The completed reply does not match this request: scope summary");
    expectClean(error);
    expect(pool.calls).toEqual([]);
  });
});

describe("a reply that carries what the SDK sets itself", () => {
  // Every name of a result, of an error and of the SDK's own steps.
  const posing = { httpStatus: 400, requestId: "req-1", kind: "sdk_rejected", result: { sql: SQL }, reply: {}, rows: [], message: "m" };
  const unknown = { code: "INVALID_RESPONSE", message: "The API sent a reply that this version of the SDK does not know" };
  const unproven = { code: "INVALID_RESPONSE", message: "The completed reply does not match this request: policy mode" };
  const cases: [string, "ask" | "guard", Record<string, unknown>, object][] = [
    ...(["ask", "guard"] as const).flatMap((method): [string, "ask" | "guard", Record<string, unknown>, object][] => [
      ["an unknown status", method, { status: "queued" }, unknown],
      ["the SDK's own word for a proof", method, { status: "proven", kind: "proven", reply: { result: { sql: SQL } } }, unknown],
    ]),
    ["completed without a proof", "ask", { status: "completed" }, unproven],
    ["completed without a proof", "guard", { status: "completed" },
      { code: "INVALID_RESPONSE", message: "completed verification does not match the request" }],
    ["a clarification", "guard", clarification({ clarificationToken: CLARIFICATION }), unknown],
  ];
  it.each(cases)("%s, given to %s", async (_, method, reply, expected) => {
    for (const httpStatus of [200, 400, 409, "400", null]) {
      api[method] = ({ bearer }) => ({ body: { ...posing, ...reply, httpStatus, echo: `Bearer ${bearer} ${FOREIGN}`, rawResponse: bearer } });
      const { pool, call } = setup();
      const error = await failure(call(method));
      expect(error).toBeInstanceOf(KaizenError);
      expect(error).toMatchObject({ ...expected, data: undefined, requestId: undefined, status: undefined });
      for (const name of ["rawResponse", "echo", "httpStatus", "result"]) expect(error).not.toHaveProperty(name);
      expectClean(error);
      expect(pool.calls).toEqual([]);
      expect(pool.log).toEqual([]);
    }
  });

  it("gives a known answer the members of the SDK and no other", async () => {
    const { pool, call } = setup();
    api.ask = ({ bearer }) => ({ body: { ...posing, status: "abstained", code: "model_abstained", result: undefined, echo: bearer } });
    expect(Object.keys(await call("ask")).sort()).toEqual(["code", "hint", "status"]);
    api.ask = ({ bearer }) => ({ body: { ...posing, status: "rejected", result: { error: "no" }, echo: bearer } });
    expect(await call("ask")).toEqual({ status: "rejected", httpStatus: 200, message: "no" });
    expect(pool.calls).toEqual([]);
  });
});

describe("a token in the reply of a failed refresh", () => {
  // No credential shape finds either of them, only the registration does.
  const OPAQUE = [CANARY, "tok\u0000CANARY\u001f0123456789abcdef"];

  /** One call has stored a token, and the clock is inside the refresh window. */
  async function refreshing(method: "ask" | "guard") {
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    const { pool, call } = setup();
    await call(method);
    now = 240_000;
    pool.calls.length = 0;
    return { pool, call };
  }
  const echoing = (token: string, status = 400) => (): Answer => ({
    status, body: { error: `no ${token} and ${CANARY}`, code: "refused", data: { token } }, headers: { "X-Request-ID": CANARY },
  });

  it.each((["ask", "guard"] as const).flatMap(method => OPAQUE.map(token => [method, token] as const)))(
    "is known to the %s that goes on with the old token (%j)", async (method, token) => {
      const { pool, call } = await refreshing(method);
      api.mint = () => ({ status: 503, body: { error: "down", token } });
      api[method] = echoing(token);
      const result = await call(method);
      expect(result).toEqual({ status: "rejected", httpStatus: 400, code: "refused", message: "no [redacted] and [redacted]" });
      expectClean(result, [token]);
      expect(api.of(method).at(-1)?.bearer).toBe("kzt_v1.token-1");
      expect(pool.calls).toEqual([]);
    });

  it("is known to every call that joined the refresh", async () => {
    const { pool, call } = await refreshing("ask");
    api.mint = () => ({ status: 503, body: { token: CANARY } });
    api.ask = echoing(CANARY);
    const results = await Promise.all(Array.from({ length: 5 }, () => call("ask")));
    expect(api.of("mint")).toHaveLength(2);
    for (const result of results) {
      expect(result).toMatchObject({ status: "rejected", message: "no [redacted] and [redacted]" });
      expect(result).not.toHaveProperty("requestId");
      expectClean(result);
    }
    expect(pool.calls).toEqual([]);
  });

  // Lower case, so that it also fits a code. No credential shape finds it.
  const SECOND = "clarcanary9876543210";
  const both = { token: CANARY, clarification: { clarificationToken: SECOND } };
  const repeating = (requestId: string, more: object = {}) => ({
    body: { ...more, error: `no ${CANARY} and ${SECOND}`, code: SECOND, data: { text: SECOND, [SECOND]: CANARY } },
    headers: { "X-Request-ID": requestId },
  });

  it.each([CANARY, SECOND])("does not hide the other credential of that reply, for every call that joined (request ID %s)", async (id) => {
    const { pool, call } = await refreshing("ask");
    api.mint = () => ({ status: 503, body: { error: "down", ...both } });
    api.ask = () => ({ status: 400, ...repeating(id) });
    const results = await Promise.all(Array.from({ length: 5 }, () => call("ask")));
    expect(api.of("mint")).toHaveLength(2);
    expect(api.of("ask").map(sent => sent.bearer)).toEqual(Array(6).fill("kzt_v1.token-1"));
    for (const result of results) {
      expect(result).toEqual({ status: "rejected", httpStatus: 400, message: "no [redacted] and [redacted]" });
      expectClean(result, [SECOND]);
    }
    expect(pool.calls).toEqual([]);
  });

  it.each([CANARY, SECOND])("does not hide the other credential in the refusal itself (request ID %s)", async (id) => {
    api.mint = () => ({ status: 403, ...repeating(id, both) });
    const { pool, call } = setup();
    for (const error of await Promise.all([failure(call("ask")), failure(call("ask")), failure(call("guard"))])) {
      expect(error).toMatchObject({ status: 403, message: "Minting a tenant token failed with HTTP status 403.", requestId: undefined, data: undefined });
      expectClean(error, [SECOND]);
    }
    expect(pool.calls).toEqual([]);
  });

  it("does not hide the other credential of a mint that succeeds", async () => {
    api.mint = () => ({ body: { ...mintReply("kzt_v1.token-1"), clarification: both.clarification } });
    api.ask = () => ({ status: 400, ...repeating(SECOND) });
    const { call } = setup();
    for (const result of await Promise.all([call("ask"), call("ask")])) {
      expect(result).toEqual({ status: "rejected", httpStatus: 400, message: `no ${CANARY} and [redacted]` });
    }
  });

  it.each([[CANARY, SHORT, "clarification"], [SHORT, SECOND, "mint"], [SHORT, SHORT, "mint"]])(
    "ends every call when one of the two is short (%s, %s)", async (token, clarificationToken, reply) => {
      const { pool, call } = await refreshing("ask");
      api.mint = () => ({ status: 503, body: { token, clarification: { clarificationToken } }, headers: { "X-Request-ID": "req-1" } });
      for (const error of await Promise.all([failure(call("ask")), failure(call("ask"))])) {
        expect(error).toMatchObject({ code: "INVALID_RESPONSE", message: `The ${reply} reply does not match this request: token`, status: undefined });
        expect(error.requestId).toBeUndefined();
        expectClean(error, [SECOND]);
      }
      expect(api.of("ask")).toHaveLength(1); // the one that stored the old token
      expect(pool.calls).toEqual([]);
    });

  const refusal = { code: "INVALID_RESPONSE", message: "The clarification reply does not match this request: expiry", data: undefined };
  const expiring = (expiresAt: string) => () => ({ body: clarification({ clarificationToken: CLARIFICATION, expiresAt }) });
  it.each([
    ["2027-01-01", "2027-01-01T00:00:00Z"], // in the text of the API and in the ISO form
    ["2027-01-01", "1 Jan 2027 00:00 UTC"], // in the ISO form alone
    ["2027-01-01T00:00:00Z", "2027-01-01T00:00:00Z"], // in the text of the API alone
  ])("refuses a clarification whose expiry shows it (%s in %s)", async (token, expiresAt) => {
    const { pool, call } = await refreshing("ask");
    api.mint = () => ({ status: 503, body: { token } });
    api.ask = expiring(expiresAt);
    const error = await failure(call("ask"));
    expect(error).toMatchObject(refusal);
    expectClean(error, [token]);
    expect(pool.calls).toEqual([]);
    api.ask = expiring("2028-02-02T00:00:00Z"); // another date is shown
    expect(await call("ask")).toMatchObject({ status: "needs_clarification", expiresAt: "2028-02-02T00:00:00.000Z" });
  });

  it("refuses an expiry that is a credential of the 401 before it", async () => {
    const ISO = "2027-01-01T00:00:00.000Z";
    const { call } = setup();
    api.ask = (_, count) => count === 1 ? { status: 401, body: { clarification: { clarificationToken: ISO } } } : expiring("2027-01-01T00:00:00Z")();
    const error = await failure(call("ask"));
    expect(api.of("ask")).toHaveLength(2);
    expect(error).toMatchObject(refusal);
    expectClean(error, [ISO]);
  });

  it("is still known after the old token was refused and replaced", async () => {
    const { pool, call } = await refreshing("ask");
    api.mint = (_, count) => count === 2 ? { status: 503, body: { token: CANARY } } : { body: mintReply(`kzt_v1.token-${count}`) };
    api.ask = (_, count) => count === 2 ? { status: 401, body: {} } : echoing(CANARY, 422)();
    const error = await failure(call("ask"));
    expect(api.of("ask").map(sent => sent.bearer)).toEqual(["kzt_v1.token-1", "kzt_v1.token-1", "kzt_v1.token-3"]);
    expect(error).toMatchObject({ status: 422, message: "no [redacted] and [redacted]", requestId: undefined });
    expectClean(error);
    expect(pool.calls).toEqual([]);
  });

  it("is known when the reply to the question is not refused but judged", async () => {
    const { pool, call } = await refreshing("ask");
    api.mint = () => ({ status: 503, body: { token: CANARY } });
    api.ask = () => ({ body: completed("postgres", "ask", { result: { sql: `SELECT id FROM t WHERE a = '${CANARY}'` } }) });
    expect((await failure(call("ask"))).message).toBe("The completed reply does not match this request: sql");
    expect(pool.calls).toEqual([]);
  });
});

describe("a tenant token whose shape a search finds only in part", () => {
  const ODD = "kzt_v1.abc!def$ghi"; // checkMint allows every visible ASCII character

  it("is known to the call that minted it, to one that waited, and to one that found it stored", async () => {
    api.mint = () => ({ body: mintReply(ODD) });
    api.ask = ({ bearer }) => ({ status: 400, body: { error: `no ${bearer}!`, code: "refused" } });
    const { pool, call } = setup();
    const results = [...await Promise.all([call("ask"), call("ask")]), await call("ask")];
    expect(api.of("mint")).toHaveLength(1);
    expect(api.of("ask").map(sent => sent.bearer)).toEqual([ODD, ODD, ODD]);
    for (const result of results) {
      expect(result).toEqual({ status: "rejected", httpStatus: 400, code: "refused", message: "no [redacted]!" });
      expectClean(result, ["!def$ghi"]);
    }
    expect(pool.calls).toEqual([]);
  });
});

describe("Retry-After", () => {
  it.each(["mint", "ask", "guard"] as const)("of %s is shown only as seconds of one day at most", async (route) => {
    for (const [sent, shown] of [["0", 0], ["60", 60], ["86400", 86_400], ["86401", undefined], ["-1", undefined]] as const) {
      api[route] = () => ({ status: 429, body: {}, headers: { "Retry-After": sent } });
      const error = await failure(setup().call(route === "guard" ? "guard" : "ask"));
      expect(error).toBeInstanceOf(KaizenRateLimitError);
      expect(error.retryAfter, sent).toBe(shown);
    }
  });
});

describe("the answer to a clarification", () => {
  it("knows the token of the clarification", async () => {
    api.ask = () => ({ body: clarification({ clarificationToken: CLARIFICATION }) });
    const { pool, call } = setup();
    const asked = await call("ask") as KaiNeedsClarification;
    api.ask = () => ({ status: 400, body: { error: `no ${CLARIFICATION}`, code: "clarification_token_invalid" } });
    const result = await asked.answer("o1");
    expect(result).toEqual({ status: "rejected", httpStatus: 400, code: "clarification_token_invalid", message: "no [redacted]" });
    expectClean(result);
    expect(pool.calls).toEqual([]);
  });

  const ODD = "kzt_v1.abc!def$ghi"; // the search for shapes finds the first part alone

  /** A clarification whose question has seen two credentials that no search for shapes finds: the token
   * that it was sent with, ODD, and the one in the reply of a refresh that failed, CANARY. */
  async function clarified() {
    let now = 0;
    vi.spyOn(tenantInternals, "now").mockImplementation(() => now);
    api.mint = (_, count) => count === 2 ? { status: 503, body: { token: CANARY } } : { body: mintReply(count === 1 ? ODD : "kzt_v1.token-3") };
    const { pool, call } = setup();
    await call("ask");
    pool.calls.length = 0;
    now = 240_000;
    api.ask = () => ({ body: clarification({ clarificationToken: CLARIFICATION }) });
    return { pool, call, asked: await call("ask") as KaiNeedsClarification };
  }

  it("knows every other credential that the question has seen", async () => {
    const { pool, asked } = await clarified();
    api.ask = () => ({ status: 400, body: { error: `no ${CANARY}, ${ODD} and ${KEY}` }, headers: { "X-Request-ID": CANARY } });
    const result = await asked.answer("o1");
    expect(api.of("ask").map(({ bearer }) => bearer)).toEqual([ODD, ODD, "kzt_v1.token-3"]);
    expect(result).toEqual({ status: "rejected", httpStatus: 400, message: "no [redacted], [redacted] and [redacted]" });
    expectClean(result, ["!def$ghi"]);
    expect(pool.calls).toEqual([]);
  });

  it("knows nothing that another answer has seen, after a hundred of them", async () => {
    const { pool, asked } = await clarified();
    const own = (n: number) => `opaque-of-answer-${n}-`; // no credential shape
    const registries = vi.spyOn(Secrets.prototype, "redact").mock.contexts;
    const sizes = new Set<number>();
    for (let n = 0; n <= 100; n++) {
      registries.length = 0;
      api.ask = () => ({ status: 400, body: {
        error: `own ${own(n)}, first ${own(0)}, last ${own(n - 1)}, question ${CANARY} ${ODD}`, clarification: { clarificationToken: own(n) },
      } });
      const shown = (other: number) => other === n ? "[redacted]" : own(other);
      expect(await asked.answer("o1")).toEqual({
        status: "rejected", httpStatus: 400, message: `own [redacted], first ${shown(0)}, last ${shown(n - 1)}, question [redacted] [redacted]`,
      });
      expect(new Set(registries).size).toBe(1);
      sizes.add((registries[0] as unknown as { searched: Set<string> }).searched.size);
    }
    expect(sizes.size).toBe(1); // the hundredth registry is not larger than the first
    expect(pool.calls).toEqual([]);
  });

  it("knows nothing of an answer that is open at the same time", async () => {
    const { asked } = await clarified();
    const SECOND = "opaque-of-the-second-answer";
    const held = deferred();
    api.ask = async (_, count) => {
      if (count === 3) await held.promise; // the first answer
      return { status: 400, body: { error: `no ${SECOND} and ${CANARY}`, ...(count === 4 && { clarification: { clarificationToken: SECOND } }) } };
    };
    const first = asked.answer("o1");
    expect(await asked.answer("o2")).toMatchObject({ message: "no [redacted] and [redacted]" });
    held.resolve();
    expect(await first).toMatchObject({ message: `no ${SECOND} and [redacted]` });
  });

  it("is judged as the answer to a new question is, whatever a failed answer before it held", async () => {
    const { pool, call, asked } = await clarified();
    const abstained = (): Answer => ({ body: { status: "abstained", code: "model_abstained" } });
    for (const status of [400, 422, 503]) {
      // The credential of this reply is the code of the next one.
      api.ask = () => ({ status, body: { code: "model_abstained", clarification: { clarificationToken: "model_abstained" } } });
      const poisoned = await outcome(asked.answer("o1"));
      expect(JSON.stringify([poisoned, (poisoned as KaizenError).data])).not.toContain("model_abstained");
      api.ask = abstained;
      const next = await asked.answer("o1");
      expect(next).toEqual({ status: "abstained", code: "model_abstained", hint: expect.any(String) });
      expect(next).toEqual(await call("ask"));
    }
    api.ask = () => ({ body: completed("postgres", "ask") });
    expect(await asked.answer("o1")).toMatchObject({ status: "completed" });
    expect(pool.calls).toEqual(["connect"]);
  });
});

describe("what is the caller's own", () => {
  it("returns the rows unread, with a credential's text in them", async () => {
    const { pool, call } = setup();
    pool.rows = [{ id: KEY, note: "kzt_v1.abcdefgh", [KEY]: 1 }];
    const result = await call("ask");
    expect(result).toMatchObject({ status: "completed", rows: [{ id: KEY, note: "kzt_v1.abcdefgh", [KEY]: 1 }] });
    expectClean(result);
  });
});

describe("an option id", () => {
  it("is never rewritten: a credential in it refuses the reply", async () => {
    const options = (...ids: string[]) => [...ids, "o2"].map(id => ({ id, label: "x", ref: { kind: "table", table: "app.orders" } }));
    for (const id of [CLARIFICATION, "a\u0001b", "x".repeat(65)]) {
      api.ask = () => ({ body: clarification({ clarificationToken: CLARIFICATION, options: options(id) }) });
      expect(await failure(setup().call("ask"))).toMatchObject(
        { code: "INVALID_RESPONSE", message: "The clarification reply does not match this request: option id" });
    }
    api.ask = () => ({ body: clarification({ options: options("Zahlung: \u00fcber 5 \u20ac") }) });
    expect((await setup().call("ask") as KaiNeedsClarification).options[0].id).toBe("Zahlung: \u00fcber 5 \u20ac");
  });
});

describe("a token that the handle refuses", () => {
  const mint = (status: number, token: unknown, id?: string, more: object = {}) => {
    api.mint = (): Answer => ({ status, body: { ...mintReply("x"), token, ...more }, headers: id === undefined ? undefined : { "X-Request-ID": id } });
    return failure(setup().call("ask"));
  };
  const LOCAL = { code: "INVALID_RESPONSE", message: "The mint reply does not match this request: token" };
  const nothing = { requestId: undefined, data: undefined, retryAfter: undefined, status: undefined };

  it("is known before the reply is validated", async () => {
    const validate = vi.spyOn(tenantInternals, "checkMint").mockImplementation((reply) => {
      throw new Error(`unexpected ${(reply as { token: string }).token} plainMARKER0123456789`);
    });
    const error = await mint(200, CANARY, undefined, { expiresAt: undefined });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(error.message).toBe("unexpected [redacted] plainMARKER0123456789");
    expectClean(error);
  });

  it("hides a request id that repeats it, and shows another", async () => {
    const hidden = await mint(400, CANARY, CANARY);
    expect(hidden).toMatchObject({ status: 400, requestId: undefined });
    expectClean(hidden);
    expect(await mint(400, CANARY, "req-harmless-1")).toMatchObject({ status: 400, requestId: "req-harmless-1" });
  });

  it.each([400, 200, 401, 503])("ends the call when it is short (status %i)", async (status) => {
    for (const token of [SHORT, "t", "a\u0000\u0000\u0000\u0000\u0000\u0000\u0000b"]) {
      const more = { error: `no ${token}`, code: "short-tok7abc-code", data: { token } };
      const requestId = `req-${SHORT}-1`;
      const error = await mint(status, token, requestId, more);
      expect(error).toMatchObject(LOCAL);
      for (const [name, value] of Object.entries(nothing)) expect(error[name]).toBe(value);
      expect(everything(error)).not.toContain("short-");
      expectClean(error);
    }
  });

  it("is searched for from eight characters", async () => {
    expect(await mint(400, "tok8abcd", "req-tok8abcd-1")).toMatchObject({ status: 400, requestId: undefined });
    expect(await mint(400, "tok8abcd", "req-plain-1")).toMatchObject({ status: 400, requestId: "req-plain-1" });
  });

  it("holds nothing when it is empty", async () => {
    expect(await mint(200, "")).toMatchObject(LOCAL);
    expect(await mint(400, "", "req-plain-1", { error: "plain text" }))
      .toMatchObject({ status: 400, requestId: "req-plain-1", message: "Minting a tenant token failed with HTTP status 400." });
  });

  it("ends the call when a clarification has a short one", async () => {
    for (const status of [200, 400]) {
      api.ask = () => ({ status, body: { ...clarification({ clarificationToken: SHORT }), error: SHORT } });
      const error = await failure(setup().call("ask"));
      expect(error).toMatchObject({ code: "INVALID_RESPONSE", message: "The clarification reply does not match this request: token" });
      expect(error.status).toBeUndefined();
      expectClean(error);
    }
  });

  it("is still known when the retry of the question fails", async () => {
    api.ask = (_, count) => count === 1 ? { status: 401, body: {} } : { status: 422, body: { error: "old kzt_v1.token-1 new kzt_v1.token-2" } };
    expect((await failure(setup().call("ask"))).message).toBe("old [redacted] new [redacted]");
  });
});

describe("the projection functions", () => {
  const secret = "S".repeat(20) + "s".repeat(20);
  const secrets = new Secrets("");
  secrets.add(secret);
  secrets.add("abc123def456"); // fits every grammar below
  const text = (value: unknown, max = 500) => safeText(value, max, secrets, "fallback");

  it("safeText cuts at the bound, and drops control characters", () => {
    for (const max of [500, 2000]) {
      expect(text("a".repeat(max), max)).toBe("a".repeat(max));
      expect(text("a".repeat(max) + "b", max)).toBe("a".repeat(max));
    }
    expect(text("a\u0000b\nc\u007fd\u009fe")).toBe("abcde");
    expect(text(7)).toBe("fallback");
    expect(text("a".repeat(499) + "\u{1f600}")).toBe("a".repeat(499));
  });

  it.each([
    ["kzt_v1.a", "[redacted]"], ["see kzc_v1.a_b-c.d now", "see [redacted] now"], ["kz_live_12345678", "[redacted]"],
    ["kz_live_1234567", "kz_live_1234567"], ["Bearer abc def", "[redacted] def"], ["bearer of news", "bearer of news"],
    ["kz_live_aaaaaaaaBearer x", "[redacted]"], [`Bearer ${"S".repeat(20)}\n${"s".repeat(20)}!`, "[redacted]"],
    [`${secret}${secret}`, "[redacted][redacted]"], ["kz_t v1.", "kz_t v1."],
  ])("safeText turns %j into %j", (input, output) => { expect(text(input)).toBe(output); });

  it("a snapshot knows what its registry knew, and then each goes its own way", () => {
    const heard: string[] = [];
    const first = new Secrets(KEY, credential => { heard.push(credential); });
    first.add(SHORT);
    first.add(CANARY);
    const copy = first.snapshot();
    for (const text of [SHORT, `x ${CANARY}`, `x ${KEY}`]) expect(copy.in(text), text).toBe(true);
    expect(copy.in(`x ${SHORT}`)).toBe(false); // a short one is compared as a whole
    copy.add("opaque-of-the-copy");
    first.add("opaque-of-the-first");
    expect([copy.in("opaque-of-the-copy"), first.in("opaque-of-the-copy")]).toEqual([true, false]);
    expect([copy.in("opaque-of-the-first"), first.in("opaque-of-the-first")]).toEqual([false, true]);
    expect(heard).toEqual([SHORT, CANARY, "opaque-of-the-first"]);
  });

  it("safeText replaces overlapping secrets as one stretch", () => {
    const two = new Secrets("aaaabbbb");
    two.add("bbbbcccc");
    expect(safeText("x aaaabbbbcccc y", 500, two, "fallback")).toBe("x [redacted] y");
  });

  it("a secret with control characters is found in the form that they leave", () => {
    const token = "opaque\u0000TOKEN\u007f0123\u009f456";
    const stripped = "opaqueTOKEN0123456";
    for (const known of [new Secrets(token), new Secrets("")]) { // as the key, and as a token
      known.add(token);
      for (const echo of [token, stripped, "opa\u0001queTOKEN\u00000123456"]) {
        expect(safeText(`a ${echo} b`, 500, known, "fallback")).toBe("a [redacted] b");
        expect(safeData({ text: echo, [stripped]: 1 }, known)).toEqual({ text: "[redacted]" });
      }
      expect(known.in(token)).toBe(true);
      expect(known.in(`x${stripped}x`)).toBe(true);
      expect(safeRequestId(stripped, known)).toBeUndefined();
    }
    expect(safeText(`a ${stripped} b`, 500, new Secrets(token), "fallback")).toBe("a [redacted] b");
    const empty = new Secrets("");
    empty.add("\u0000"); // nothing is left of it, and nothing may match everything
    expect(safeText("plain", 500, empty, "fallback")).toBe("plain");
    expect(safeText("", 500, empty, "fallback")).toBe("");
  });

  it("safeText falls back when a secret is left", () => {
    const key = new Secrets("red");
    expect(safeText("a red one", 500, key, "fallback")).toBe("fallback"); // the marker holds the key
    const short = new Secrets("");
    short.add(SHORT);
    expect(safeText(SHORT, 500, short, "fallback")).toBe("fallback");
  });

  it("safeText replaces before it cuts", () => {
    const rest = Array.from({ length: 560 }, (_, n) => String.fromCharCode(97 + (n % 26))).join("");
    const at = (offset: number) => `${rest.slice(0, offset)}${secret}${rest.slice(offset)}`;
    const expected = (offset: number) => `${rest.slice(0, offset)}[redacted]${rest.slice(offset)}`.slice(0, 500);
    expect(expected(0)).toBe(`[redacted]${rest.slice(0, 490)}`);
    expect(expected(480)).toBe(`${rest.slice(0, 480)}[redacted]${rest.slice(480, 490)}`);
    expect(expected(495)).toBe(`${rest.slice(0, 495)}[reda`);
    for (const offset of [0, 480, 495]) {
      expect(at(offset)).toHaveLength(600);
      expect(text(at(offset))).toBe(expected(offset));
      expect(text(at(offset))).toHaveLength(500);
    }
    expect(text(at(480).replace("Ss", "S\u0000s"))).toBe(expected(480));
  });

  it("safeRequestId", () => {
    for (const id of ["a", "A-9".padEnd(64, "x")]) expect(safeRequestId(id, secrets)).toBe(id);
    for (const id of ["", "x".repeat(65), "a_b", "a.b", "a b", 7, undefined, "abc123def456", "x-abc123def456"]) {
      expect(safeRequestId(id, secrets)).toBeUndefined();
    }
  });

  it("safeCode", () => {
    for (const code of ["a", "a".repeat(64), "clarification_stale"]) expect(safeCode(code, secrets)).toBe(code);
    for (const code of ["", "a".repeat(65), "Abc", "9a", "a-b", 7, "abc123def456"]) expect(safeCode(code, secrets)).toBeUndefined();
  });

  it("safeOptionId", () => {
    for (const id of ["a", "x".repeat(64), "\u20ac".repeat(21), " a "]) expect(safeOptionId(id, secrets)).toBe(id);
    for (const id of ["", "x".repeat(65), "\u20ac".repeat(22), "a\tb", 7, "abc123def456"]) expect(safeOptionId(id, secrets)).toBeUndefined();
  });

  it("safeExpiry", () => {
    for (const date of ["2027-01-01T00:00:00Z", "2027-01-01T01:00:00+01:00", "1 Jan 2027 00:00 UTC"]) {
      expect(safeExpiry(date, secrets)).toBe("2027-01-01T00:00:00.000Z");
    }
    for (const date of ["", "soon", 7, null, undefined, "+275760-09-14T00:00:00Z"]) expect(safeExpiry(date, secrets)).toBeUndefined();
    const dated = new Secrets("");
    dated.add("2027-01-01T00:00:00.000Z");
    expect(safeExpiry("2027-01-01T00:00:00Z", dated)).toBeUndefined();
    expect(safeExpiry("2027-01-01T00:00:01Z", dated)).toBe("2027-01-01T00:00:01.000Z");
  });

  it("safeRetryAfter", () => {
    for (const seconds of [0, 1.5, 86_400]) expect(safeRetryAfter(seconds)).toBe(seconds);
    for (const seconds of [-1, 86_401, Number.NaN, Infinity, "60", undefined]) expect(safeRetryAfter(seconds)).toBeUndefined();
  });

  it("safeData", () => {
    expect(safeData({ a: { b: { c: { d: 1, e: { f: 1 }, g: [1] } } } }, secrets)).toEqual({ a: { b: { c: { d: 1 } } } });
    const members = Object.fromEntries(Array.from({ length: 33 }, (_, n) => [`m${n}`, n]));
    expect(Object.keys(safeData(members, secrets)!)).toEqual(Object.keys(members).slice(0, 32));
    expect(safeData({ list: Array.from({ length: 33 }, (_, n) => n) }, secrets)!.list).toHaveLength(32);
    const own = JSON.parse('{"__proto__": 1, "abc123def456": 1, "kz_live_12345678": 1, "a b": 1, "ok": null, "constructor": true}') as object;
    expect(Object.entries(safeData(own, secrets)!)).toEqual([["ok", null], ["constructor", true]]);
    expect(safeData({ text: `a${secret}b` }, secrets)).toEqual({ text: "a[redacted]b" });
    for (const code of ["Not A Code", "abc123def456", 7, null, { a: 1 }]) {
      expect(safeData({ code, ok: 1, list: [{ code, ok: 1 }] }, secrets)).toEqual({ ok: 1, list: [{ ok: 1 }] });
    }
    expect(safeData({ code: "verify_timeout", inner: { code: "a1" } }, secrets)).toEqual({ code: "verify_timeout", inner: { code: "a1" } });
    for (const value of [undefined, null, "x", [1]]) expect(safeData(value, secrets)).toBeUndefined();
  });
});
