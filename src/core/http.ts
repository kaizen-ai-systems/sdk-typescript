import { DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS, KaizenConfig, SDK_VERSION } from "./config";
import { KaizenAuthError, KaizenError, KaizenRateLimitError } from "./errors";

type JsonObject = Record<string, unknown>;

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

  async get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  async request<T>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
    return this.send(method, path, "json", body, extraHeaders) as Promise<T>;
  }

  async deleteNoContent(path: string): Promise<void> {
    await this.send("DELETE", path, "no-content");
  }

  private async send(
    method: string, path: string, responseType: "json" | "no-content", body?: unknown, extraHeaders?: Record<string, string>,
  ): Promise<unknown> {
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

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const headers = this.buildHeaders(method, hasBody);
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          if (typeof v === "string" && v.trim().length > 0) {
            headers[k] = v;
          }
        }
      }
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (responseType === "no-content" && res.status < 400) {
        const body = await res.arrayBuffer();
        if (res.status !== 204 || body.byteLength !== 0) {
          throw new KaizenError("Expected HTTP 204 with an empty body", res.status, "INVALID_RESPONSE",
            res.headers.get("X-Request-ID") ?? undefined);
        }
        return;
      }
      const data = await this.parseJsonBody(res);
      this.throwIfHttpError(res.status, data, res.headers);
      return data;
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof KaizenError) {
        throw error;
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
    }
  }

  private buildHeaders(method: string, hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (hasBody && method !== "GET") {
      headers["Content-Type"] = "application/json";
    }
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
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
    const message = typeof data.error === "string" ? data.error : "Request failed";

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
