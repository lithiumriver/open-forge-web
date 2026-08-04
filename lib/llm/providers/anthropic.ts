import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import {
  createMessage as anthropicCreate,
  streamMessage as anthropicStream,
  extractUsage,
  type ClaudeModel,
  type MessageRequest,
} from "@/lib/anthropic";

import type { LlmMessage, LlmProvider, LlmRequest, LlmStream } from "../types";

/** Translate a neutral request into the Anthropic client's request shape. */
function toAnthropicRequest(req: LlmRequest): MessageRequest {
  return {
    system: req.system,
    messages: req.messages,
    tools: req.tools,
    cacheSystemPrompt: req.cacheSystemPrompt,
    config: req.config
      ? {
          // Any string is a valid API model id; the SDK union is narrower.
          model: req.config.model as ClaudeModel | undefined,
          effort: req.config.effort,
          thinking: req.config.thinking,
          maxTokens: req.config.maxTokens,
        }
      : undefined,
  };
}

/** Extract concatenated text from an Anthropic message's content blocks. */
function textOf(message: Anthropic.Messages.Message): string {
  return message.content
    .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function toLlmMessage(message: Anthropic.Messages.Message): LlmMessage {
  return {
    id: message.id,
    model: message.model,
    stopReason: message.stop_reason,
    text: textOf(message),
    usage: extractUsage(message.usage),
  };
}

export const anthropicProvider: LlmProvider = {
  id: "anthropic",

  async createMessage(req) {
    const { message } = await anthropicCreate(toAnthropicRequest(req));
    const llm = toLlmMessage(message);
    return { message: llm, usage: llm.usage };
  },

  streamMessage(req): LlmStream {
    const sdkStream = anthropicStream(toAnthropicRequest(req));
    return {
      async *[Symbol.asyncIterator]() {
        for await (const event of sdkStream) {
          if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta"
          ) {
            yield { type: "text_delta", text: event.delta.text };
          }
        }
      },
      async finalMessage() {
        return toLlmMessage(await sdkStream.finalMessage());
      },
      abort() {
        sdkStream.abort();
      },
    };
  },
};
