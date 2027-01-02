import { afterEach, describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { HttpClient } from "../core/http";
import { KaizenAuthError, KaizenError, KaizenRateLimitError } from "../core/errors";

const fetchMock = vi.fn();

function mockResponse(body: unknown, status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

describe("HttpClient", () => {
  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  it("throws auth error on 401", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ error: "bad key" }, 401, { "X-Request-ID": "req-auth-1" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    await expect(client.get("/x")).rejects.toMatchObject({
      name: KaizenAuthError.name,
      requestId: "req-auth-1",
      data: {
        error: "bad key",
      },
    });
  });

  it("throws rate limit error with retry-after on 429", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ error: "slow down" }, 429, { "Retry-After": "7", "X-Request-ID": "req-rate-1" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    await expect(client.get("/x")).rejects.toMatchObject({
      name: KaizenRateLimitError.name,
      retryAfter: 7,
      requestId: "req-rate-1",
      data: {
        error: "slow down",
      },
    });
  });

  it("preserves structured error response data", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ error: "bad sql", sql: "select *", warnings: ["blocked"] }, 422, {
        "X-Request-ID": "req-query-1",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    await expect(client.post("/v1/akuma/queries/interactive", {})).rejects.toMatchObject({
      name: KaizenError.name,
      status: 422,
      requestId: "req-query-1",
      data: {
        error: "bad sql",
        sql: "select *",
        warnings: ["blocked"],
      },
    });
  });

  it("preserves typed 429 body on err.data when driven through real fetch transport", async () => {
    // Real-transport test for the new err.data preservation logic.
    // Drives a {status:"dropped",triggeredBy:...} body through fetch -> HttpClient
    // -> KaizenRateLimitError so the data round-trips through the actual
    // throwIfHttpError path, not a fake-error injection.
    fetchMock.mockResolvedValue(
      mockResponse(
        { status: "dropped", triggeredBy: "33333333-3333-3333-3333-333333333333" },
        429,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    await expect(client.post("/v1/enzan/pricing/refresh", {})).rejects.toMatchObject({
      name: KaizenRateLimitError.name,
      status: 429,
      data: { status: "dropped", triggeredBy: "33333333-3333-3333-3333-333333333333" },
    });
  });

  it("preserves typed 409 body on err.data when driven through real fetch transport", async () => {
    fetchMock.mockResolvedValue(mockResponse({ status: "stale" }, 409));
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    await expect(client.post("/v1/enzan/pricing/offers", { gpu: {} })).rejects.toMatchObject({
      status: 409,
      data: { status: "stale" },
    });
  });

  it("tags a client-timeout abort with code TIMEOUT", async () => {
    // The client's own AbortController fires on the configured timeout; fetch
    // rejects with a runtime AbortError. controller.signal.aborted is ground
    // truth that OUR timeout fired, so the wrapper tags a stable "TIMEOUT" code.
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("The user aborted a request.", "AbortError"));
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k", timeout: 10 });
    await expect(client.get("/slow")).rejects.toMatchObject({
      name: KaizenError.name,
      code: "TIMEOUT",
    });
  });

  it("tags a network-layer fetch failure (TypeError, not aborted) with code NETWORK", async () => {
    // A dropped/reset connection or DNS/TLS/CORS failure rejects fetch with a
    // TypeError (Safari "Load failed", Chrome "Failed to fetch"). The controller
    // never fired, so this is NOT an abort — the wrapper tags a stable "NETWORK"
    // code (status undefined) so the UI shows a clear message, not the raw string.
    fetchMock.mockRejectedValue(new TypeError("Load failed"));
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    const err = await client.post("/x", {}).then(
      () => {
        throw new Error("expected rejection");
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KaizenError);
    expect((err as KaizenError).code).toBe("NETWORK");
    expect((err as KaizenError).status).toBeUndefined();
    expect((err as KaizenError).message).toBe("Load failed");
  });

  it("wraps a non-abort, non-TypeError failure in a generic KaizenError with no code", async () => {
    // A plain Error that is neither an abort nor a network-layer TypeError must
    // fall through to the generic wrapper: no TIMEOUT, no NETWORK code.
    fetchMock.mockRejectedValue(new Error("something odd"));
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    const err = await client.get("/x").then(
      () => {
        throw new Error("expected rejection");
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KaizenError);
    expect((err as KaizenError).code).toBeUndefined();
    expect((err as KaizenError).message).toBe("something odd");
  });

  it("does not lift a server-supplied code:NETWORK onto the error (keeps numeric status)", async () => {
    // Pins the invariant the dashboard's isNetworkError guard relies on: even when
    // a SERVER error body literally contains code:"NETWORK", the parser must NOT
    // lift it onto the KaizenError — throwIfHttpError passes code as undefined and
    // the error carries a numeric HTTP status. This proves a server body can never
    // masquerade as the client-only NETWORK signal, so status===undefined safely
    // distinguishes a real client network drop from a server error.
    fetchMock.mockResolvedValue(mockResponse({ code: "NETWORK", error: "upstream boom" }, 502));
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    const err = await client.get("/x").then(
      () => {
        throw new Error("expected rejection");
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KaizenError);
    expect(typeof (err as KaizenError).status).toBe("number");
    expect((err as KaizenError).status).toBe(502);
    expect((err as KaizenError).code).not.toBe("NETWORK");
  });

  it("tags a circular/unserializable request body as a plain KaizenError, NOT NETWORK", async () => {
    // FIX-1 serialization guard: JSON.stringify on a circular (or BigInt) body
    // throws a TypeError BEFORE fetch is reached. That is a client-side request-
    // construction error, so it must be a plain KaizenError with no code — never
    // mislabeled a network failure. The fetch mock is irrelevant (never called)
    // but is stubbed anyway so the test is hermetic.
    fetchMock.mockResolvedValue(mockResponse({ ok: true }, 200));
    vi.stubGlobal("fetch", fetchMock);

    const body: Record<string, unknown> = {};
    body.self = body;

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    const err = await client.post("/x", body).then(
      () => {
        throw new Error("expected rejection");
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KaizenError);
    expect((err as KaizenError).code).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends SDK user agent header in server runtime", async () => {
    fetchMock.mockResolvedValue(mockResponse({ ok: true }, 200));
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    await client.get("/x");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.com/x",
      expect.objectContaining({
        headers: expect.objectContaining({
          "User-Agent": "kaizen-typescript/0.30.0",
        }),
      }),
    );
  });

  it("reads the status of an error whose body is null", async () => {
    fetchMock.mockResolvedValue(mockResponse(null, 401));
    vi.stubGlobal("fetch", fetchMock);
    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    await expect(client.get("/x")).rejects.toMatchObject({ name: KaizenAuthError.name, status: 401, message: "Request failed" });
  });

  it("sendWith uses the settings it is given and stops at the caller's signal", async () => {
    fetchMock.mockImplementation(async () => mockResponse({ ok: true }, 200));
    vi.stubGlobal("fetch", fetchMock);
    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    const settings = client.settings();
    client.setApiKey("k2");
    client.setBaseUrl("https://other.example.com");
    const abort = new AbortController();
    const removed = vi.spyOn(abort.signal, "removeEventListener");
    expect(await client.sendWith(settings, "token", "/x", { a: 1 }, { signal: abort.signal })).toEqual({ status: 200, body: { ok: true } });
    expect(fetchMock).toHaveBeenCalledWith("https://example.com/x", expect.objectContaining({
      method: "POST", body: '{"a":1}', headers: expect.objectContaining({ Authorization: "Bearer token" }),
    }));
    expect(removed).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation((_url: string, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      const abortError = () => reject(new DOMException("aborted", "AbortError"));
      if (signal.aborted) abortError();
      signal.addEventListener("abort", abortError);
    }));
    const open = client.sendWith(settings, "token", "/x", {}, { signal: abort.signal });
    abort.abort();
    await expect(open).rejects.toMatchObject({ code: "CANCELED" });
    await expect(client.sendWith(settings, "token", "/x", {}, { signal: abort.signal })).rejects.toMatchObject({ code: "CANCELED" });
  });

  it("sendWith gives the body of a 200 alone, and the other methods that of every status below 400", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    const send = () => client.sendWith(client.settings(), "token", "/x", {});
    for (const status of [200, 201, 202, 299, 302]) {
      fetchMock.mockImplementation(async () => mockResponse({ ok: true }, status));
      expect(await send()).toEqual({ status, body: status === 200 ? { ok: true } : undefined });
      expect(fetchMock.mock.lastCall?.[1]).toHaveProperty("redirect", "manual");
      expect(await client.post("/x", {})).toEqual({ ok: true });
      expect(await client.get("/x")).toEqual({ ok: true });
      expect(fetchMock.mock.lastCall?.[1]).not.toHaveProperty("redirect");
    }
    fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
    expect(await send()).toEqual({ status: 204, body: undefined });
    expect(await client.deleteNoContent("/x")).toBeUndefined();
  });

  it("sendWith waits for no body of another status, and ends that request", async () => {
    const signals: AbortSignal[] = [];
    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    for (const status of [202, 200]) {
      vi.stubGlobal("fetch", async (_url: string, { signal }: { signal: AbortSignal }) => {
        signals.push(signal);
        return new Response(status === 200 ? "{}" : new ReadableStream(), { status }); // the second one never ends
      });
      expect(await client.sendWith(client.settings(), "token", "/x", {})).toEqual({ status, body: status === 200 ? {} : undefined });
    }
    expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
  });

  it("sendWith tells of a 401 before it reads the body, and of no other status", async () => {
    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    for (const status of [200, 202, 400, 401, 403, 500]) {
      const events: string[] = [];
      vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
        pull(controller) { events.push("read"); controller.error(new TypeError("terminated")); },
      }, { highWaterMark: 0 }), { status }));
      const sent = client.sendWith(client.settings(), "token", "/x", {}, { refused: () => { events.push("refused"); } });
      await sent.catch((error: KaizenError) => { events.push(error.code ?? ""); });
      expect(events, `${status}`).toEqual(status === 202 ? [] : [...(status === 401 ? ["refused"] : []), "read", "NETWORK"]);
    }
  });

  // What fetch throws in the middle of a body, and what another fetch could throw there.
  it.each([["a TypeError", new TypeError("terminated")], ["another error", new Error("socket hang up")]])(
    "sendWith throws a refusal without its body when statusDecides, and no status otherwise: %s", async (_, broken) => {
      const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
      const headers = { "X-Request-ID": "req-1", "Retry-After": "5" };
      for (const status of [200, 400, 401, 403, 404, 429, 500, 503, 599]) {
        vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('{"error":"half of a te')); },
          pull(controller) { controller.error(broken); },
        }), { status, headers }));
        const send = (statusDecides?: boolean) => client.sendWith(client.settings(), "token", "/x", {}, { statusDecides })
          .catch((error: unknown) => error);
        const lost = { message: broken.message, status: undefined, code: broken instanceof TypeError ? "NETWORK" : undefined, requestId: undefined };
        for (const statusDecides of [undefined, false]) expect(await send(statusDecides), `${status}`).toMatchObject(lost);
        const error = await send(true);
        expect(error, `${status}`).toMatchObject(status === 200 ? lost : { message: "Request failed", status, requestId: "req-1", data: {} });
        expect(error instanceof KaizenAuthError, `${status}`).toBe(status === 401);
        if (status === 429) expect(error).toMatchObject({ code: "RATE_LIMIT", retryAfter: 5 });
      }
    });

  it("sendWith takes a reply that fetch got by following a redirect for a hidden redirect", async () => {
    const client = new HttpClient({ baseUrl: "https://example.com", apiKey: "k" });
    const refused = vi.fn();
    for (const redirected of [true, false]) {
      for (const status of [200, 401, 503]) {
        let request: AbortSignal | undefined;
        vi.stubGlobal("fetch", async (_url: string, { signal }: { signal: AbortSignal }) => {
          request = signal;
          return Object.defineProperty(new Response('{"ok":true}', { status }), "redirected", { value: redirected });
        });
        const send = client.sendWith(client.settings(), "token", "/x", {}, { refused, statusDecides: true }).catch((error: KaizenError) => error.status);
        expect(await send).toEqual(redirected ? { status: 0, body: undefined } : status === 200 ? { status, body: { ok: true } } : status);
        expect(request?.aborted).toBe(redirected);
        if (status === 200) expect(await client.get("/x")).toEqual({ ok: true }); // the other methods follow redirects
      }
      expect(refused).toHaveBeenCalledTimes(redirected ? 0 : 1);
    }
  });

  // The headers arrive at once and the body only after `delay`, or never.
  const slowBody = (delay?: number) => async (_url: string, { signal }: { signal: AbortSignal }) => new Response(new ReadableStream({
    start(controller) {
      if (delay !== undefined) {
        setTimeout(() => {
          if (signal.aborted) return;
          controller.enqueue(new TextEncoder().encode('{"status":"abstained","code":"model_abstained"}'));
          controller.close();
        }, delay);
      }
      signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
    },
  }));
  const calls: [string, (http: HttpClient) => Promise<unknown>][] = [
    ["an ordinary request", http => http.get("/x")],
    ["a question", http => new AkumaClient(http).queryInteractive({ dialect: "postgres", mode: "sql-only", prompt: "q" })],
    ["a verify request", http => new AkumaClient(http).verifyTenantSql({ dialect: "postgres", sql: "SELECT 1" })],
  ];
  it.each(calls.flatMap(([name, call]) => [undefined, 400, 2500].map(timeout => ({ name, call, timeout }))))(
    "bounds the body of $name with the timeout $timeout", async ({ call, timeout }) => {
      vi.useFakeTimers();
      try {
        const limit = timeout ?? 30_000;
        const http = new HttpClient({ baseUrl: "https://example.com", apiKey: "k", timeout });
        let state: unknown = "open";
        const run = () => {
          state = "open";
          void call(http).then(() => { state = "done"; }, (error: KaizenError) => { state = error.code; });
        };
        vi.stubGlobal("fetch", slowBody());
        run();
        await vi.advanceTimersByTimeAsync(limit - 1);
        expect(state).toBe("open");
        await vi.advanceTimersByTimeAsync(1);
        expect(state).toBe("TIMEOUT");

        vi.stubGlobal("fetch", slowBody(limit - 1));
        run();
        await vi.advanceTimersByTimeAsync(limit - 1);
        expect(state).toBe("done");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
});
