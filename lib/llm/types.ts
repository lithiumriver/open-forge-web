import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import type {
  EffortLevel,
  SystemPrompt,
  ThinkingConfig,
  TokenUsage,
} from "@/lib/anthropic";

export type LlmProviderId = "anthropic" | "openai-compatible";

/**
 * Provider-neutral per-request overrides. `model`/`maxTokens` are honored by
 * every adapter; `effort`/`thinking` are HINTS that non-Anthropic adapters may
 * ignore.
 */
export interface LlmConfig {
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly thinking?: ThinkingConfig;
  readonly maxTokens?: number;
}

/** A model request, independent of provider. Messages/tools reuse the SDK's shapes (text-only in this app). */
export interface LlmRequest {
  system?: SystemPrompt;
  messages: Anthropic.Messages.MessageParam[];
  tools?: Anthropic.Messages.ToolUnion[];
  config?: LlmConfig;
  /** Honored by the anthropic adapter (cache_control); ignored by openai. Default true. */
  cacheSystemPrompt?: boolean;
}

export type LlmStreamEvent = { type: "text_delta"; text: string };

export interface LlmMessage {
  readonly id: string;
  readonly model: string;
  readonly stopReason: string | null;
  /** Fully assembled response text. */
  readonly text: string;
  readonly usage: TokenUsage;
}

export interface LlmResult {
  readonly message: LlmMessage;
  readonly usage: TokenUsage;
}

export interface LlmStream extends AsyncIterable<LlmStreamEvent> {
  finalMessage(): Promise<LlmMessage>;
  abort(): void;
}

export interface LlmProvider {
  readonly id: LlmProviderId;
  createMessage(req: LlmRequest): Promise<LlmResult>;
  streamMessage(req: LlmRequest): LlmStream;
}
