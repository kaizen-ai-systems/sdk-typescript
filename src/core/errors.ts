export class KaizenError extends Error {
  /** Extra fields from the error response body (e.g. conversationId). */
  public data?: Record<string, unknown>;
  constructor(
    message: string,
    public status?: number,
    public code?: string,
    public requestId?: string,
    data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "KaizenError";
    this.data = data;
  }
}

export class KaizenAuthError extends KaizenError {
  constructor(message = "Invalid or missing API key", requestId?: string, data?: Record<string, unknown>) {
    super(message, 401, "AUTH_ERROR", requestId, data);
    this.name = "KaizenAuthError";
  }
}

/** A verified query has more rows than the reply's row cap, and the entry point
 * that ran it has no way to say so. No rows are returned. */
export class KaizenResultTruncatedError extends KaizenError {
  constructor(public rowCap: number) {
    super(
      `The result has more rows than the cap of ${rowCap}. ` +
        `Use executeVerifiedResult to read the first ${rowCap} and see that rows were left out.`,
      undefined,
      "RESULT_TRUNCATED",
    );
    this.name = "KaizenResultTruncatedError";
  }
}

export class KaizenRateLimitError extends KaizenError {
  constructor(
    message = "Rate limit exceeded",
    public retryAfter?: number,
    requestId?: string,
    data?: Record<string, unknown>,
  ) {
    super(message, 429, "RATE_LIMIT", requestId, data);
    this.name = "KaizenRateLimitError";
  }
}
