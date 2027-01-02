import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HttpClient } from "../core/http";
import { KaizenAuthError, KaizenError, KaizenRateLimitError } from "../core/errors";
import {
  type Capability, DEAD_ZONE_MS, ISSUE_MARGIN_MS, type Learn, MAX_PENDING_MINTS, type Mint, type Operation, reconfigured,
  TenantTokenCache,
} from "../core/tokenCache";
import { type Deferred, deferred, failure, watchRejections } from "./tenant_fixtures";

watchRejections({ beforeAll, afterAll });

interface Inside {
  generation: number;
  entries: Map<string, { generation: number; tenantId: string; token: string; expiresAtMs: number; refreshAtMs: number }>;
  pending: Map<string, { generation: number }>;
  unresolved: number;
}

/** A cache with a clock that the test moves and mints that the test settles. */
function setup({ ttlSeconds = 300, size = 1000 } = {}) {
  let generation = 0;
  let count = 0;
  const state = {
    now: 5_000,
    mints: [] as { capability: Capability; tenantId: string; signal: AbortSignal; generation: number }[],
    mint: (async (_op, _capability, tenantId) => `${tenantId}#${++count}`) as Mint,
  };
  const cache = new TenantTokenCache((op, capability, tenantId, signal, learn) => {
    state.mints.push({ capability, tenantId, signal, generation: op.generation });
    return state.mint(op, capability, tenantId, signal, learn);
  }, { ttlSeconds, size, now: () => state.now });
  const op = (): Operation => {
    const mine = generation;
    return { generation: mine, baseUrl: "", apiKey: "", timeout: 1, check() { if (mine !== generation) throw reconfigured(); } };
  };
  const reset = () => { generation++; cache.clear(); };
  const get = async (tenantId: string, capability: Capability = "ask", learn: Learn = () => undefined) =>
    (await cache.get(op(), capability, tenantId, learn)).token;
  return { state, cache, op, reset, get, inside: cache as unknown as Inside };
}

/** Mints that stay open until the test settles them by tenant, in the order they began. */
function open(state: { mint: Mint }): Map<string, Deferred<string>[]> {
  const flights = new Map<string, Deferred<string>[]>();
  state.mint = (_op, _capability, tenantId) => {
    const flight = deferred<string>();
    flights.set(tenantId, [...(flights.get(tenantId) ?? []), flight]);
    return flight.promise;
  };
  return flights;
}

const httpError = (status: number) => status === 401 ? new KaizenAuthError() : status === 429 ? new KaizenRateLimitError()
  : new KaizenError("no", status);

describe("one mint per tenant", () => {
  it("joins a hundred callers and keeps the capabilities apart", async () => {
    const { state, get, inside } = setup();
    const flights = open(state);
    const calls = Array.from({ length: 100 }, () => get("A"));
    const guard = get("A", "guard");
    expect(state.mints.map(mint => mint.capability)).toEqual(["ask", "guard"]);
    flights.get("A")![0].resolve("t-ask");
    flights.get("A")![1].resolve("t-guard");
    expect(new Set(await Promise.all(calls))).toEqual(new Set(["t-ask"]));
    expect(await guard).toBe("t-guard");
    expect(inside.pending.size).toBe(0);
    expect(inside.unresolved).toBe(0);
  });

  it("uses a tenant id byte for byte", async () => {
    const { state, get } = setup();
    const tenants = ["A", "a", "A ", "\u00e9", "e\u0301"];
    const tokens = await Promise.all(tenants.map(tenant => get(tenant)));
    expect(new Set(tokens).size).toBe(tenants.length);
    expect(await Promise.all(tenants.map(tenant => get(tenant)))).toEqual(tokens);
    expect(state.mints).toHaveLength(tenants.length);
  });

  it.each([["another tenant", { tenantId: "B" }], ["another generation", { generation: 7 }]])(
    "does not use an entry of %s", async (_, wrong) => {
      const { state, get, inside } = setup();
      await get("A");
      const [key, entry] = [...inside.entries][0];
      inside.entries.set(key, { ...entry, token: "planted", ...wrong });
      expect(await get("A")).toBe("A#2");
      expect(state.mints).toHaveLength(2);
      expect([...inside.entries.values()].map(({ token }) => token)).toEqual(["A#2"]);
    });

  it("gives a failure to every waiter, stores nothing and mints again on the next call", async () => {
    const { state, get, inside } = setup();
    const flights = open(state);
    const calls = [get("A"), get("A"), get("A")].map(failure);
    const error = httpError(500);
    flights.get("A")![0].reject(error);
    expect(await Promise.all(calls)).toEqual([error, error, error]);
    expect([inside.pending.size, inside.entries.size, inside.unresolved]).toEqual([0, 0, 0]);
    const next = get("A");
    flights.get("A")![1].resolve("t2");
    expect(await next).toBe("t2");
  });

  it("leaves nothing behind when the mint throws before it returns a promise", async () => {
    const { state, get, inside } = setup();
    state.mint = () => { throw new Error("at once"); };
    expect((await failure(get("A"))).message).toBe("at once");
    expect([inside.pending.size, inside.unresolved]).toEqual([0, 0]);
  });
});

describe("a reset", () => {
  it("stores nothing of a mint that began before it", async () => {
    const { state, get, reset, inside } = setup();
    const flights = open(state);
    const call = failure(get("A"));
    reset();
    expect(state.mints[0].signal.aborted).toBe(true);
    flights.get("A")![0].resolve("old");
    expect((await call).code).toBe("CLIENT_RECONFIGURED");
    expect(inside.entries.size).toBe(0);
    const next = get("A");
    flights.get("A")![1].resolve("new");
    expect(await next).toBe("new");
    expect(state.mints.map(mint => mint.generation)).toEqual([0, 1]);
  });

  it("does not fall back to the old token during a refresh", async () => {
    const { state, get, reset, inside } = setup();
    await get("A");
    state.now += 240_000;
    const flights = open(state);
    const call = failure(get("A"));
    reset();
    flights.get("A")![0].reject(httpError(503));
    expect((await call).code).toBe("CLIENT_RECONFIGURED");
    expect(inside.entries.size).toBe(0);
  });

  it("lets a flight remove only its own pending entry", async () => {
    const { state, get, reset, inside } = setup();
    const flights = open(state);
    const first = failure(get("A"));
    reset();
    const second = get("A");
    const [flight] = inside.pending.values();
    expect(state.mints.map(mint => mint.generation)).toEqual([0, 1]);
    expect(inside.unresolved).toBe(2);
    flights.get("A")![0].resolve("old");
    expect((await first).code).toBe("CLIENT_RECONFIGURED");
    expect([...inside.pending.values()]).toEqual([flight]);
    const joined = get("A");
    expect(state.mints).toHaveLength(2);
    flights.get("A")![1].resolve("new");
    expect(await Promise.all([second, joined])).toEqual(["new", "new"]);
    expect([inside.pending.size, inside.unresolved]).toEqual([0, 0]);
  });
});

describe("the bound on open mints", () => {
  it("starts 256 and refuses the 257th, unless it has a usable token", async () => {
    const { state, get, inside } = setup();
    await get("cached");
    state.now += 240_000; // in the refresh window
    const flights = open(state);
    const calls = Array.from({ length: MAX_PENDING_MINTS }, (_, n) => get(`t${n}`));
    expect(state.mints).toHaveLength(1 + 256);
    expect((await failure(get("one more"))).code).toBe("TOKEN_MINT_BUSY");
    expect(await get("cached")).toBe("cached#1");
    state.now += 49_000; // in the dead zone
    expect((await failure(get("cached"))).code).toBe("TOKEN_MINT_BUSY");
    expect(state.mints).toHaveLength(1 + 256);
    state.now -= 49_000;
    flights.get("t0")![0].resolve("t0");
    await calls[0];
    const late = get("one more");
    expect(state.mints).toHaveLength(1 + 257);
    for (const [, [flight]] of flights) flight.resolve("t");
    await Promise.all([...calls, late]);
    expect(inside.unresolved).toBe(0);
  });

  /** A cache on the real HttpClient. A fetch that ignores its signal never settles by itself. */
  function overHttp(honorsAbort: boolean, timeout = 30_000) {
    const requests: { signal: AbortSignal; answer: Deferred<Response> }[] = [];
    vi.stubGlobal("fetch", (_url: string, { signal }: { signal: AbortSignal }) => {
      const answer = deferred<Response>();
      requests.push({ signal, answer });
      if (honorsAbort) signal.addEventListener("abort", () => answer.reject(new DOMException("aborted", "AbortError")));
      return answer.promise;
    });
    const http = new HttpClient({ baseUrl: "https://api.example.com", apiKey: "k", timeout });
    const { state, ...rest } = setup();
    state.mint = async (_op, _capability, tenantId, signal) =>
      ((await http.sendWith(http.settings(), "k", "/mint", { tenantId }, { signal })).body as { token: string }).token;
    return { requests, state, ...rest };
  }
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("frees the permits of a reset when fetch honors the abort", async () => {
    const { requests, get, reset, inside } = overHttp(true);
    const calls = Array.from({ length: 256 }, (_, n) => failure(get(`t${n}`)));
    expect(inside.unresolved).toBe(256);
    reset();
    expect(requests.every(({ signal }) => signal.aborted)).toBe(true);
    expect(new Set((await Promise.all(calls)).map(error => error.code))).toEqual(new Set(["CLIENT_RECONFIGURED"]));
    expect(inside.unresolved).toBe(0);
    const next = get("t0");
    expect(requests).toHaveLength(257);
    requests[256].answer.resolve(new Response('{"token":"new"}'));
    expect(await next).toBe("new");
  });

  it("keeps counting them across resets when fetch ignores the abort", async () => {
    vi.useFakeTimers();
    const { requests, get, reset, inside } = overHttp(false);
    const calls = Array.from({ length: 256 }, (_, n) => failure(get(`t${n}`)));
    for (let round = 0; round < 10; round++) {
      reset();
      expect(inside.unresolved).toBe(256);
      expect((await failure(get("next"))).code).toBe("TOKEN_MINT_BUSY");
    }
    await vi.advanceTimersByTimeAsync(60_000); // past the HTTP timeout, which works by aborting
    expect(inside.unresolved).toBe(256);
    expect(requests).toHaveLength(256);
    requests[0].answer.resolve(new Response('{"token":"old"}'));
    await calls[0];
    expect(inside.unresolved).toBe(255);
    const next = get("next");
    expect(requests).toHaveLength(257);
    expect((await failure(get("another"))).code).toBe("TOKEN_MINT_BUSY");
    for (const { answer } of requests) answer.resolve(new Response('{"token":"t"}'));
    expect(await next).toBe("t");
    await Promise.all(calls);
    expect(inside.unresolved).toBe(0);
  });

  it.each([30_000, 400, 2_500])("returns the token of a body that ends a millisecond before the timeout of %i ms", async (timeout) => {
    vi.useFakeTimers();
    const { get, inside } = overHttp(true, timeout);
    vi.stubGlobal("fetch", async (_url: string, { signal }: { signal: AbortSignal }) => new Response(new ReadableStream({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode('{"token":"in time"}'));
          controller.close();
        }, timeout - 1);
      },
    })));
    let token: string | undefined;
    void get("A").then((minted) => { token = minted; });
    await vi.advanceTimersByTimeAsync(timeout - 2);
    expect([token, inside.unresolved]).toEqual([undefined, 1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(token).toBe("in time");
    expect([inside.pending.size, inside.unresolved, inside.entries.size]).toEqual([0, 0, 1]);
    expect(vi.getTimerCount()).toBe(0);
    expect(await get("A")).toBe("in time"); // it was stored
  });

  it.each([30_000, 400, 2_500])("frees the permit of a body that never comes after %i ms", async (timeout) => {
    vi.useFakeTimers();
    const { get, inside } = overHttp(true, timeout);
    vi.stubGlobal("fetch", async (_url: string, { signal }: { signal: AbortSignal }) => new Response(new ReadableStream({
      start(controller) { signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError"))); },
    })));
    let error: Record<string, unknown> | undefined;
    void failure(get("A")).then((caught) => { error = caught; });
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(error).toBeUndefined();
    expect(inside.unresolved).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(error).toMatchObject({ code: "TIMEOUT" });
    expect([inside.pending.size, inside.unresolved]).toEqual([0, 0]);
  });
});

/** Counts the work on a map: each call, each step of an iterator and each entry that forEach visits. */
function metered(map: Map<unknown, unknown>): { steps: number } {
  const meter = { steps: 0 };
  const own = map as unknown as Record<PropertyKey, unknown>;
  for (const name of ["get", "has", "set", "delete", "keys", "values", "entries", Symbol.iterator, "forEach"] as const) {
    const real = (map[name] as (...args: unknown[]) => unknown).bind(map);
    own[name] = (...args: unknown[]) => {
      meter.steps++;
      if (name === "forEach") {
        return real((...entry: unknown[]) => { meter.steps++; (args[0] as (...entry: unknown[]) => void)(...entry); });
      }
      const result = real(...args);
      if (name === "keys" || name === "values" || name === "entries" || name === Symbol.iterator) {
        const iterator = result as Iterator<unknown>;
        const next = iterator.next.bind(iterator);
        iterator.next = () => { meter.steps++; return next(); };
      }
      return result;
    };
  }
  return meter;
}

describe("the bound on entries", () => {
  it.each([2, 7, 1000])("keeps the %i most recently used", async (size) => {
    const { state, get, inside } = setup({ size });
    const tenants = Array.from({ length: size }, (_, n) => `t${n}`);
    for (const tenant of tenants) await get(tenant);
    expect(inside.entries.size).toBe(size);
    for (const tenant of tenants) await get(tenant);
    expect(state.mints).toHaveLength(size);
    await get("t0"); // now t1 is the oldest
    await get("one more");
    expect(inside.entries.size).toBe(size);
    expect([...inside.entries.values()].map(entry => entry.tenantId))
      .toEqual([...tenants.slice(2), "t0", "one more"]);
  });

  it.each([2, 7, 1000])("does the same work for each of 10,000 inserts at a size of %i", async (size) => {
    const { state, get, inside } = setup({ size });
    const { entries } = inside;
    const meter = metered(entries);
    let most = 0;
    const filling = new Set<number>();
    const full = new Set<number>();
    for (let n = 0; n < 10_000; n++) {
      meter.steps = 0;
      await get(`t${n}`);
      (n < size ? filling : full).add(meter.steps);
      most = Math.max(most, inside.entries.size);
    }
    expect(inside.entries).toBe(entries); // the map that was counted
    expect(state.mints).toHaveLength(10_000);
    expect(most).toBe(size);
    expect([...inside.entries.values()].map(entry => entry.tenantId)).toEqual(Array.from({ length: size }, (_, n) => `t${10_000 - size + n}`));
    // A read, a removal of the same key and a write. In a full map also an iterator, one step of it
    // and the removal of that key.
    expect([...filling]).toEqual([3]);
    expect([...full]).toEqual([6]);
    // The meter sees a scan, in whichever way the map is read.
    const scans: (() => unknown)[] = [
      () => [...entries.keys()][0], () => [...entries.values()], () => [...entries.entries()], () => [...entries], () => Array.from(entries),
      () => new Map(entries), () => { for (const entry of entries) void entry; }, () => entries.forEach(() => undefined),
    ];
    for (const scan of scans) {
      meter.steps = 0;
      scan();
      expect(meter.steps, String(scan)).toBeGreaterThan(size);
    }
  });
});

describe("the lifetime of a token", () => {
  it("rests on these constants", () => {
    expect({ DEAD_ZONE_MS, ISSUE_MARGIN_MS, MAX_PENDING_MINTS }).toEqual({ DEAD_ZONE_MS: 10_000, ISSUE_MARGIN_MS: 1_000, MAX_PENDING_MINTS: 256 });
  });

  // From the start of the mint: refresh, dead zone and expiry, in milliseconds.
  const table = [[60, 29_000, 49_000, 59_000], [300, 239_000, 289_000, 299_000], [3600, 2_879_000, 3_589_000, 3_599_000]];

  it.each(table)("of %i s", async (ttlSeconds, refresh, dead, expiry) => {
    const margin = Math.max(30_000, ttlSeconds * 200);
    expect([refresh, dead, expiry]).toEqual([
      ttlSeconds * 1000 - ISSUE_MARGIN_MS - margin, ttlSeconds * 1000 - ISSUE_MARGIN_MS - DEAD_ZONE_MS, ttlSeconds * 1000 - ISSUE_MARGIN_MS,
    ]);
    const { state, get, inside } = setup({ ttlSeconds });
    const start = state.now;
    await get("A");
    expect([...inside.entries.values()][0]).toMatchObject({ refreshAtMs: start + refresh, expiresAtMs: start + expiry });

    state.now = start + refresh - 1;
    expect(await get("A")).toBe("A#1");
    expect(state.mints).toHaveLength(1);
    state.mint = async () => { throw httpError(503); };
    state.now = start + refresh;
    expect(await get("A")).toBe("A#1"); // the fallback
    expect(state.mints).toHaveLength(2);
    state.now = start + dead - 1;
    expect(await get("A")).toBe("A#1");
    state.now = start + dead;
    expect((await failure(get("A"))).status).toBe(503);
    state.mint = async () => "fresh";
    expect(await get("A")).toBe("fresh");
  });

  it.each([60, 300, 3600].flatMap(ttl => [0, 0.9, 0.999].map(fraction => [ttl, fraction])))(
    "holds for a server that drops the fraction of the second (ttl %i, fraction %f)", async (ttlSeconds, fraction) => {
      const { state, get } = setup({ ttlSeconds });
      const start = state.now;
      // The server's clock is the client's, shifted. It mints in whole seconds.
      const server = () => 1_700_000_000_000 + fraction * 1000 + (state.now - start);
      const issue = async () => `${Math.floor(server() / 1000) + ttlSeconds}`;
      const left = (token: string) => Number(token) * 1000 - server();
      state.mint = issue;
      const token = await get("A");
      state.mint = async () => { throw httpError(503); };
      const end = ttlSeconds * 1000;
      for (const at of [end - 31_100, end - 11_100, end - 11_001, end - 11_000, end - 10_500, end - 9_000]) {
        state.now = start + at;
        const sent = await get("A").catch(() => undefined);
        expect(sent).toBe(at < end - 11_000 ? token : undefined);
        if (sent !== undefined) expect(left(sent)).toBeGreaterThan(10_000);
      }
    });

  it("does not read the wall clock", async () => {
    const { state, get } = setup();
    const wall = vi.spyOn(Date, "now");
    for (const shift of [86_400_000, -86_400_000, 0]) {
      wall.mockReturnValue(1_700_000_000_000 + shift);
      expect(await get("A")).toBe("A#1");
    }
    expect(state.mints).toHaveLength(1);
    expect(wall).not.toHaveBeenCalled();
    wall.mockRestore();
  });

  it("gives the deadline with the token, and refuses it again at the dead zone", async () => {
    const { state, cache, op } = setup();
    const start = state.now;
    const learn = () => undefined;
    const minted = await cache.get(op(), "ask", "A", learn);
    expect(minted).toMatchObject({ token: "A#1", expiresAtMs: start + 299_000 });
    expect((await cache.get(op(), "ask", "A", learn)).expiresAtMs).toBe(start + 299_000); // from the cache too
    state.now = start + 288_999;
    expect(() => cache.requireLife(minted)).not.toThrow();
    state.now = start + 289_000; // ten seconds are left
    expect(() => cache.requireLife(minted)).toThrow(expect.objectContaining({ code: "TOKEN_LIFETIME" }));
  });

  it("refuses a token whose mint took too long, and accepts one a millisecond faster", async () => {
    for (const [took, code] of [[289_000, "TOKEN_LIFETIME"], [288_999, undefined]] as const) {
      const { state, get } = setup();
      state.mint = async () => { state.now += took; return "slow"; };
      if (code) expect((await failure(get("A"))).code).toBe(code);
      else expect(await get("A")).toBe("slow");
    }
  });
});

describe("a failed refresh", () => {
  const transient: [string, KaizenError][] = [
    ["NETWORK", new KaizenError("x", undefined, "NETWORK")], ["TIMEOUT", new KaizenError("x", undefined, "TIMEOUT")],
    ...[429, 500, 503, 599].map((status): [string, KaizenError] => [`${status}`, httpError(status)]),
    ["503 and NETWORK", new KaizenError("x", 503, "NETWORK")], ["429 and TIMEOUT", new KaizenError("x", 429, "TIMEOUT")],
  ];
  const lasting: [string, unknown][] = [
    ...[400, 401, 403, 404, 499, 600].map((status): [string, unknown] => [`${status}`, httpError(status)]),
    ...[200, 302, 400, 401, 403, 404, 499, 600].flatMap(status => ["NETWORK", "TIMEOUT"].map(
      (code): [string, unknown] => [`${status} and ${code}`, new KaizenError("x", status, code)])),
    ["INVALID_RESPONSE", new KaizenError("x", undefined, "INVALID_RESPONSE")],
    ["CLIENT_RECONFIGURED", reconfigured()], ["a bug", new Error("bug")],
  ];

  it.each(transient)("with %s uses the old token until the dead zone", async (_, error) => {
    const { state, get } = setup();
    await get("A");
    state.mint = async () => { throw error; };
    state.now += 240_000;
    expect(await get("A")).toBe("A#1");
    state.now += 49_000;
    expect(await failure(get("A"))).toBe(error);
  });

  it.each(lasting)("with %s is thrown", async (_, error) => {
    const { state, get } = setup();
    await get("A");
    state.mint = async () => { throw error; };
    state.now += 240_000;
    expect(await failure(get("A"))).toBe(error);
  });

  it("does not fall back to a token that was evicted or replaced", async () => {
    const { state, cache, op, get } = setup();
    await get("A");
    state.now += 240_000;
    const flights = open(state);
    const call = failure(get("A"));
    cache.evict(op(), "ask", "A", "A#1");
    flights.get("A")![0].reject(httpError(503));
    expect((await call).status).toBe(503);
  });
});

describe("the credentials of a reply", () => {
  it.each([["succeeds", undefined], ["fails and the old token is used", 503], ["fails", 403]] as const)(
    "reach every caller of a mint that %s, before the caller goes on", async (_, status) => {
      const { state, get } = setup();
      await get("A");
      state.now += 240_000;
      const held = deferred();
      state.mint = async (_op, _capability, _tenantId, _signal, learn) => {
        learn("early");
        await held.promise;
        learn("late");
        if (status) throw httpError(status);
        return "fresh";
      };
      const events: string[][] = [[], [], []];
      const calls = events.map(seen => get("A", "ask", credential => { seen.push(credential); })
        .then(token => { seen.push(`got ${token}`); }, (error: KaizenError) => { seen.push(`threw ${error.status}`); }));
      held.resolve();
      await Promise.all(calls);
      expect(state.mints).toHaveLength(2);
      const end = status === undefined ? "got fresh" : status === 503 ? "got A#1" : "threw 403";
      expect(events).toEqual(Array(3).fill(["early", "late", end]));
    });

  it("do not reach a caller that waited for another mint, or for none", async () => {
    const { state, get } = setup();
    state.mint = async (_op, capability, tenantId, _signal, learn) => { learn(`${capability} ${tenantId}`); return `t ${tenantId}`; };
    const seen: string[] = [];
    await Promise.all([get("A"), get("A", "guard"), get("B", "ask", credential => { seen.push(credential); })]);
    expect(seen).toEqual(["ask B"]);
    await get("A", "ask", credential => { seen.push(credential); }); // from the cache
    expect(seen).toEqual(["ask B"]);
  });
});

describe("evict", () => {
  it("removes only the token that was refused, of this generation", async () => {
    const { state, cache, op, get, inside } = setup();
    const old = await get("A");
    state.now += 240_000;
    const fresh = await get("A");
    cache.evict(op(), "ask", "A", old);
    cache.evict({ ...op(), generation: 9 }, "ask", "A", fresh);
    cache.evict(op(), "guard", "A", fresh);
    expect(await get("A")).toBe(fresh);
    cache.evict(op(), "ask", "A", fresh);
    expect(inside.entries.size).toBe(0);
  });
});
