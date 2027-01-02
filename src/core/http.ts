import { DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS, KaizenConfig, SDK_VERSION } from "./config";
import { KaizenAuthError, KaizenError, KaizenRateLimitError } from "./errors";

type JsonObject = Record<string, unknown>;

/** The settings that one request uses. */
export interface HttpSettings {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeout: number;
}

/** What a caller of sendWith can add to a request. */
export interface SendOptions {
  /** An abort of it ends the request, as the timeout does. */
  readonly signal?: AbortSignal;
  /** Called for a 401 before its body is read, because the body can fail to arrive. */
  readonly refused?: () => void;
  /** A status from 400 on is the error also when its body does not arrive. Without this
   * member such a request fails with NETWORK or TIMEOUT, and the status is lost. */
  readonly statusDecides?: boolean;
}

/** An answer with a status below 400. */
export interface HttpReply {
  readonly status: number;
  /** The parsed JSON. Absent when the request accepts only a 200 and got another status. */
  readonly body: unknown;
}

export class HttpClient {
  private baseUrl: string;
  private apiKey: string;
  private timeout: number;

  constructor(config: KaizenConfig = {}) {
    this.baseUrl = config.baseUrl || DEFAULT_BASE_URL;
    this.apiKey = config.apiKey || "";
    this.timeout = config.timeout || DEFAULT_TIMEOUT_MS;
  }

  setApiKey(key: string): void {
    this.apiKey = key;
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url;
  }

  /** The settings of this moment. A later setApiKey or setBaseUrl does not change them. */
  settings(): HttpSettings {
    return { baseUrl: this.baseUrl, apiKey: this.apiKey, timeout: this.timeout };
  }

  /** Posts with the given settings and bearer, and never reads the client's own. Only a
   * 200 brings a body: a redirect is not followed, and the caller gets every other
   * status below 400 without what came with it. */
  async sendWith(settings: HttpSettings, bearer: string, path: string, body: unknown, options?: SendOptions): Promise<HttpReply> {
    return this.send("POST", path, "only-200", body, undefined, { ...settings, apiKey: bearer }, options);
  }

  async get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  async request<T>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
    return (await this.send(method, path, "json", body, extraHeaders)).body as T;
  }

  async deleteNoContent(path: string): Promise<void> {
    await this.send("DELETE", path, "no-content");
  }

  private async send(
    method: string, path: string, responseType: "json" | "no-content" | "only-200", body?: unknown, extraHeaders?: Record<string, string>,
    { baseUrl, apiKey, timeout }: HttpSettings = this.settings(), { signal, refused, statusDecides }: SendOptions = {},
  ): Promise<HttpReply> {
    const hasBody = body !== undefined;
    // Serialize the body BEFORE opening the network try. A circular/BigInt body
    // makes JSON.stringify throw a TypeError, which — if it happened inside the
    // network try — would be mislabeled a NETWORK failure. This is a client-side
    // request-construction error, so tag it as a plain KaizenError (no code).
    let payload: string | undefined;
    try {
      payload = hasBody ? JSON.stringify(body) : undefined;
    } catch (error) {
      throw new KaizenError(error instanceof Error ? error.message : "Invalid request body");
    }

    // One limit covers the request and the reading of its body. A response that
    // sends its headers and then stalls ends at the same time as one that never comes.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel);

    try {
      const headers = this.buildHeaders(method, hasBody, apiKey);
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          if (typeof v === "string" && v.trim().length > 0) {
            headers[k] = v;
          }
        }
      }
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
        ...(responseType === "only-200" && { redirect: "manual" as const }),
      });

      if (responseType === "only-200") {
        // A redirect that fetch hides has the status 0. One that a fetch has followed all
        // the same counts as that: not even the status is from the address that was asked.
        const status = res.redirected ? 0 : res.status;
        if (status < 400 && status !== 200) {
          controller.abort(); // nobody reads the body
          return { status, body: undefined };
        }
      }
      if (res.status === 401) refused?.();
      if (responseType === "no-content" && res.status < 400) {
        const body = await res.arrayBuffer();
        if (res.status !== 204 || body.byteLength !== 0) {
          throw new KaizenError("Expected HTTP 204 with an empty body", res.status, "INVALID_RESPONSE",
            res.headers.get("X-Request-ID") ?? undefined);
        }
        return { status: res.status, body: undefined };
      }
      const data = await this.parseJsonBody(res).catch((error: unknown) => {
        if (statusDecides && res.status >= 400) return {}; // for such a status only the reading can fail
        throw error;
      });
      this.throwIfHttpError(res.status, data, res.headers);
      return { status: res.status, body: data };
    } catch (error) {
      if (error instanceof KaizenError) {
        throw error;
      }
      if (signal?.aborted) {
        throw new KaizenError("The request was canceled", undefined, "CANCELED");
      }
      if (controller.signal.aborted) {
        // Our request-timeout controller fired. Abort phrasing varies by runtime
        // (Chrome/Firefox/Safari/undici), so tag a stable machine-readable code.
        throw new KaizenError(
          error instanceof Error ? error.message : "Request timed out",
          undefined,
          "TIMEOUT",
        );
      }
      if (error instanceof TypeError) {
        // A fetch that rejects WITHOUT an abort is a network-layer failure: the
        // connection was dropped/reset/refused, or DNS/TLS/CORS failed. Browsers
        // throw a TypeError here (Safari "Load failed", Chrome "Failed to fetch").
        // Tag a stable code so the UI shows a clear message, not the raw browser
        // string. (Aborts are handled above; KaizenErrors returned earlier; body
        // serialization is guarded before the try.) Residual: a fetch-config
        // TypeError (invalid header/URL at the fetch() call) also lands here and
        // classifies as NETWORK — an unavoidable fetch-API limitation.
        throw new KaizenError(error.message, undefined, "NETWORK");
      }
      throw new KaizenError(error instanceof Error ? error.message : "Unknown error");
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", cancel);
    }
  }

  private buildHeaders(method: string, hasBody: boolean, apiKey: string): Record<string, string> {
    const headers: Record<string, string> = {};
    if (hasBody && method !== "GET") {
      headers["Content-Type"] = "application/json";
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    if (typeof window === "undefined") {
      headers["User-Agent"] = `kaizen-typescript/${SDK_VERSION}`;
    }
    return headers;
  }

  private async parseJsonBody(res: Response): Promise<JsonObject> {
    const raw = await res.text();
    if (!raw) {
      return {};
    }
    try {
      return JSON.parse(raw) as JsonObject;
    } catch {
      if (res.status >= 400) {
        return { error: raw };
      }
      const requestId = res.headers.get("X-Request-ID") ?? undefined;
      throw new KaizenError("Invalid JSON response", res.status, "INVALID_JSON", requestId);
    }
  }

  private throwIfHttpError(status: number, data: JsonObject, headers: Headers): void {
    if (status < 400) {
      return;
    }
    const requestId = headers.get("X-Request-ID") ?? undefined;
    // A body of `null` is valid JSON too, and must not hide the status.
    const message = typeof data?.error === "string" ? data.error : "Request failed";

    if (status === 401) {
      throw new KaizenAuthError(message, requestId, data as Record<string, unknown>);
    }
    if (status === 429) {
      const retryAfterRaw = headers.get("Retry-After");
      const retryAfter = retryAfterRaw ? Number(retryAfterRaw) : undefined;
      throw new KaizenRateLimitError(
        message,
        Number.isFinite(retryAfter) ? retryAfter : undefined,
        requestId,
        data as Record<string, unknown>,
      );
    }

    throw new KaizenError(message, status, undefined, requestId, data as Record<string, unknown>);
  }
}
