import "server-only";

import { serverEnv } from "@/lib/env";

import { anthropicProvider } from "./providers/anthropic";
import { openAiCompatibleProvider } from "./providers/openai-compatible";
import type { LlmProvider } from "./types";

let cached: LlmProvider | undefined;

/** The configured provider, chosen by `LLM_PROVIDER` and built once. */
export function getLlmProvider(): LlmProvider {
  if (!cached) {
    cached =
      serverEnv.LLM_PROVIDER === "anthropic"
        ? anthropicProvider
        : openAiCompatibleProvider;
  }
  return cached;
}

/** Test-only reset so a changed `LLM_PROVIDER` takes effect. */
export function resetLlmProvider(): void {
  cached = undefined;
}

export type {
  LlmConfig,
  LlmMessage,
  LlmProvider,
  LlmProviderId,
  LlmRequest,
  LlmResult,
  LlmStream,
  LlmStreamEvent,
} from "./types";

export { LlmApiError, classifyLlmError, isRetryable } from "./errors";
