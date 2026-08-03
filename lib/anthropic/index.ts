import "server-only";

// Config
export {
  DEFAULT_MODEL,
  DEFAULT_CLAUDE_CONFIG,
  STREAM_MAX_TOKENS,
  resolveConfig,
  type ClaudeModel,
  type EffortLevel,
  type ThinkingDisplay,
  type ThinkingConfig,
  type ClaudeConfig,
} from "./config";

// Messages client (streaming + prompt caching)
export {
  getAnthropicClient,
  resetAnthropicClient,
  createMessage,
  streamMessage,
  streamMessageToFinal,
  type SystemPrompt,
  type MessageRequest,
  type MessageResult,
} from "./client";

// Typed usage extraction (for metering)
export { extractUsage, sumUsage, type TokenUsage } from "./usage";

// Typed error handling (429/5xx)
export {
  ClaudeApiError,
  classifyAnthropicError,
  isRetryable,
  type ClaudeErrorKind,
} from "./errors";
