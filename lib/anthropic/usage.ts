import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

/**
 * Per-call token usage, extracted from a Claude response for downstream
 * metering (NF-05 / auth-admin consumes this). All fields are plain numbers so
 * they can be summed, persisted, and serialized without touching the SDK's
 * nullable `Usage` shape.
 */
export interface TokenUsage {
  /** Uncached input tokens processed at full price. */
  readonly inputTokens: number;
  /** Output tokens generated (inclusive billing total). */
  readonly outputTokens: number;
  /** Input tokens read from the prompt cache (~0.1x price). */
  readonly cacheReadInputTokens: number;
  /** Input tokens written to the prompt cache (~1.25x price). */
  readonly cacheCreationInputTokens: number;
  /**
   * Output tokens spent on internal reasoning (a read-only decomposition of
   * `outputTokens`, not additive). `null` when the model did not report it.
   */
  readonly thinkingTokens: number | null;
  /** Total input tokens = uncached + cache-read + cache-write. */
  readonly totalInputTokens: number;
  /** Grand total = total input + output. */
  readonly totalTokens: number;
}

/**
 * Normalize the SDK's nullable `Usage` object into a fully-populated
 * {@link TokenUsage}. Works for both Messages and Beta (Managed Agents) usage
 * shapes, which share these field names.
 */
export function extractUsage(usage: Anthropic.Messages.Usage): TokenUsage {
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  const cacheReadInputTokens = usage.cache_read_input_tokens ?? 0;
  const cacheCreationInputTokens = usage.cache_creation_input_tokens ?? 0;
  const thinkingTokens = usage.output_tokens_details?.thinking_tokens ?? null;

  const totalInputTokens =
    inputTokens + cacheReadInputTokens + cacheCreationInputTokens;

  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    thinkingTokens,
    totalInputTokens,
    totalTokens: totalInputTokens + outputTokens,
  };
}

/** Add two usage records — useful for aggregating multi-call metering. */
export function sumUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const totalInputTokens = a.totalInputTokens + b.totalInputTokens;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    cacheCreationInputTokens:
      a.cacheCreationInputTokens + b.cacheCreationInputTokens,
    thinkingTokens:
      a.thinkingTokens === null && b.thinkingTokens === null
        ? null
        : (a.thinkingTokens ?? 0) + (b.thinkingTokens ?? 0),
    totalInputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}
