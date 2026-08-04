import "server-only";

import {
  ClaudeApiError,
  classifyAnthropicError,
  isRetryable,
} from "@/lib/anthropic";

/**
 * The neutral error type surfaced to route handlers. It IS `ClaudeApiError`
 * (same `kind`/`retryable`/`status` fields) — every adapter classifies its own
 * SDK errors into this shape, so handlers branch on `.kind`, never on provider.
 */
export const LlmApiError = ClaudeApiError;
export type LlmApiError = ClaudeApiError;

export { isRetryable };

/**
 * Idempotent classifier for the neutral layer. An already-typed error is
 * returned unchanged; anything else is normalized (reusing the Anthropic
 * classifier, which maps unknown values to kind "unknown").
 */
export function classifyLlmError(err: unknown): ClaudeApiError {
  return classifyAnthropicError(err);
}
