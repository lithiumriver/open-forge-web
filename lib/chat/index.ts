/**
 * PRD Chat — the conversational surface (PRD-FR-01/02).
 *
 * Composes the layers that already exist rather than re-implementing them: the
 * Messages client + prompt caching from `lib/anthropic`, the verbatim skill loader
 * from `lib/forge`, the usage limit from `lib/limits`, metering from `lib/usage`,
 * and project ownership from `lib/projects`.
 *
 * NOTE: `./validation` is intentionally NOT re-exported — it depends on the HTTP
 * error layer (`@/lib/api/errors` -> Auth.js), which would make this barrel
 * unimportable from plain Node contexts. Route handlers import it directly (the
 * same convention as `lib/projects`).
 */

export { CHAT_CONTENT_MAX, InvalidChatTurnError } from "./errors";

export {
  MESSAGE_ROLES,
  completeAssistantTurn,
  listTurns,
  parseTurnContent,
  recordPartialAssistantTurn,
  startUserTurn,
  toMessageParams,
  type ChatTurn,
  type MessageRole,
  type StartUserTurnInput,
  type StartedTurn,
} from "./messages";

export {
  CHAT_SYSTEM_SKILL,
  CHAT_USAGE_KIND,
  buildChatRequest,
  chatSystemPrompt,
} from "./prompt";

export {
  SSE_HEADERS,
  streamChatTurn,
  type StreamChatTurnInput,
} from "./stream";
