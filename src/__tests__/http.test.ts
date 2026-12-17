import { afterEach, describe, expect, it, vi } from "vitest";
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
          "User-Agent": "kaizen-typescript/0.25.0",
        }),
      }),
    );
  });
});
