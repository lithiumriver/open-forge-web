import "server-only";

import Anthropic from "@anthropic-ai/sdk";

/**
 * Typed error handling for the Anthropic API (NF-05).
 *
 * The SDK already retries 408/409/429/5xx with exponential backoff
 * (`maxRetries`); this layer classifies whatever error *escapes* that retry
 * budget into a small, stable set of kinds so route handlers can map them to
 * HTTP responses and metering without string-matching SDK messages.
 */

export type ClaudeErrorKind =
  | "rate_limit" // 429 — retryable
  | "overloaded" // 529 — retryable
  | "server" // other 5xx — retryable
  | "connection" // network failure before a response — retryable
  | "timeout" // request/user-abort timeout — retryable
  | "authentication" // 401
  | "permission" // 403
  | "not_found" // 404
  | "bad_request" // 400/422 and other 4xx
  | "unknown";

const RETRYABLE: ReadonlySet<ClaudeErrorKind> = new Set([
  "rate_limit",
  "overloaded",
  "server",
  "connection",
  "timeout",
]);

/**
 * A normalized, typed wrapper around any error thrown by the Anthropic SDK.
 * Callers branch on `kind` / `retryable`, not on the message.
 */
export class ClaudeApiError extends Error {
  readonly kind: ClaudeErrorKind;
  readonly retryable: boolean;
  /** HTTP status, when the error carried an API response. */
  readonly status: number | undefined;
  /** Seconds to wait before retrying, from the `retry-after` header (429/529). */
  readonly retryAfterSeconds: number | undefined;
  /** Anthropic `request_id`, for support / tracing. */
  readonly requestId: string | null | undefined;
  /** The original error, preserved for logging. */
  readonly cause: unknown;

  constructor(
    kind: ClaudeErrorKind,
    message: string,
    options: {
      status?: number;
      retryAfterSeconds?: number;
      requestId?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "ClaudeApiError";
    this.kind = kind;
    this.retryable = RETRYABLE.has(kind);
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.requestId = options.requestId;
    this.cause = options.cause;
  }
}

function retryAfterFromHeaders(
  headers: Headers | undefined,
): number | undefined {
  const raw = headers?.get("retry-after");
  if (!raw) {
    return undefined;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) ? seconds : undefined;
}

function kindForStatus(status: number | undefined): ClaudeErrorKind {
  switch (status) {
    case 429:
      return "rate_limit";
    case 529:
      return "overloaded";
    case 401:
      return "authentication";
    case 403:
      return "permission";
    case 404:
      return "not_found";
    case 400:
    case 422:
      return "bad_request";
    default:
      if (status !== undefined && status >= 500) {
        return "server";
      }
      if (status !== undefined && status >= 400) {
        return "bad_request";
      }
      return "unknown";
  }
}

/**
 * Classify any thrown value into a {@link ClaudeApiError}. Idempotent: passing
 * an existing `ClaudeApiError` returns it unchanged.
 */
export function classifyAnthropicError(err: unknown): ClaudeApiError {
  if (err instanceof ClaudeApiError) {
    return err;
  }

  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new ClaudeApiError("timeout", err.message, { cause: err });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ClaudeApiError("connection", err.message, { cause: err });
  }

  if (err instanceof Anthropic.APIError) {
    // `status`/`headers` are typed `undefined` on some subclasses; read defensively.
    const status = err.status as number | undefined;
    const headers = err.headers as Headers | undefined;
    const kind = kindForStatus(status);
    return new ClaudeApiError(kind, err.message, {
      status,
      retryAfterSeconds: retryAfterFromHeaders(headers),
      requestId: err.requestID,
      cause: err,
    });
  }

  const message = err instanceof Error ? err.message : String(err);
  return new ClaudeApiError("unknown", message, { cause: err });
}

/** Convenience predicate for retry loops. */
export function isRetryable(err: unknown): boolean {
  return classifyAnthropicError(err).retryable;
}
