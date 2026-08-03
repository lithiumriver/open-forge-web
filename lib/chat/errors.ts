/**
 * Chat-domain errors (PRD Chat).
 *
 * Deliberately PURE — no `next/server`, no `@/lib/session`, no `@/lib/api/errors`
 * (which pulls in Auth.js). The chat persistence seam validates its OWN inputs
 * while staying free of the HTTP layer, exactly as `lib/projects/errors.ts` does,
 * so `lib/chat/messages.ts` stays importable from plain Node contexts
 * (integration tests, scripts, workers).
 *
 * `lib/api/errors.ts` maps this onto the shared JSON error envelope.
 */

/**
 * A chat turn was submitted with an unusable `content` (empty, not a string, or
 * over {@link CHAT_CONTENT_MAX}). Surfaces as HTTP 400.
 */
export class InvalidChatTurnError extends Error {
  readonly status = 400 as const;
  readonly code = "BAD_REQUEST" as const;
  constructor(message = "Invalid chat turn") {
    super(message);
    this.name = "InvalidChatTurnError";
  }
}

/** Upper bound on a single turn's text (a user answer, not a document). */
export const CHAT_CONTENT_MAX = 100_000;
