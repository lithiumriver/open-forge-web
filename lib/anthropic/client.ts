import "server-only";

import Anthropic from "@anthropic-ai/sdk";

import { serverEnv } from "@/lib/env";

import { resolveConfig, STREAM_MAX_TOKENS, type ClaudeConfig } from "./config";
import { classifyAnthropicError } from "./errors";
import { extractUsage, type TokenUsage } from "./usage";

/**
 * Server-side Anthropic client wrapping the Messages API with streaming and
 * prompt caching (Foundation Task 3.1).
 *
 * SECURITY (SP-01): the API key is read ONLY from the server-only `serverEnv`,
 * never from a `NEXT_PUBLIC_` variable, and this module imports `server-only`
 * so it can never be bundled into a Client Component. Key resolution is lazy —
 * the client is constructed on first use, so importing this module performs no
 * I/O and never touches the secret.
 */

let cachedClient: Anthropic | undefined;

/**
 * The shared, lazily-constructed Anthropic SDK client. Other modules in
 * `lib/anthropic` (including the Managed Agents client) reuse this instance so
 * there is a single place where the key is read.
 */
export function getAnthropicClient(): Anthropic {
  if (!cachedClient) {
    cachedClient = new Anthropic({
      apiKey: serverEnv.ANTHROPIC_API_KEY,
      // SDK auto-retries 408/409/429/5xx + connection errors with backoff.
      maxRetries: 2,
    });
  }
  return cachedClient;
}

/** Test-only reset so mocked-SDK unit tests don't leak a cached instance. */
export function resetAnthropicClient(): void {
  cachedClient = undefined;
}

/** System prompt: a plain string or pre-built cacheable text blocks. */
export type SystemPrompt = string | Anthropic.Messages.TextBlockParam[];

export interface MessageRequest {
  /** Optional system prompt. Cached by default (see `cacheSystemPrompt`). */
  system?: SystemPrompt;
  messages: Anthropic.Messages.MessageParam[];
  tools?: Anthropic.Messages.ToolUnion[];
  /** Per-request config overrides (model / effort / thinking / maxTokens). */
  config?: Partial<ClaudeConfig>;
  /**
   * Add a `cache_control` breakpoint on the system prompt so its (large,
   * stable) prefix is cached — e.g. a verbatim Forge skill loaded via
   * `lib/forge`. Default `true`. Ignored when there is no system prompt.
   */
  cacheSystemPrompt?: boolean;
}

/**
 * Turn a system prompt into cacheable text blocks. A `cache_control` marker on
 * the (single) block caches tools + system together, preserving the prompt
 * prefix across requests (vision §12.2 — avoid cache-invalidating drift).
 */
function normalizeSystem(
  system: SystemPrompt | undefined,
  cache: boolean,
): Anthropic.Messages.TextBlockParam[] | undefined {
  if (system === undefined) {
    return undefined;
  }
  const blocks: Anthropic.Messages.TextBlockParam[] =
    typeof system === "string" ? [{ type: "text", text: system }] : system;
  if (!cache || blocks.length === 0) {
    return blocks;
  }
  // Mark the last block; any earlier ones share the cached prefix.
  return blocks.map((block, i) =>
    i === blocks.length - 1
      ? { ...block, cache_control: { type: "ephemeral" } }
      : block,
  );
}

/**
 * Build the Messages request body from a {@link MessageRequest} + resolved
 * config. Shared by the streaming and non-streaming paths so thinking / effort
 * / caching behave identically.
 */
function buildBody(
  req: MessageRequest,
  maxTokensDefault: number,
): Anthropic.Messages.MessageCreateParamsNonStreaming {
  const cfg = resolveConfig(req.config);
  const thinking: Anthropic.Messages.ThinkingConfigParam = cfg.thinking.enabled
    ? { type: "adaptive", display: cfg.thinking.display }
    : { type: "disabled" };
  const system = normalizeSystem(req.system, req.cacheSystemPrompt ?? true);

  return {
    model: cfg.model,
    max_tokens: req.config?.maxTokens ?? maxTokensDefault,
    thinking,
    output_config: { effort: cfg.effort },
    ...(system ? { system } : {}),
    ...(req.tools ? { tools: req.tools } : {}),
    messages: req.messages,
  };
}

export interface MessageResult {
  message: Anthropic.Messages.Message;
  /** Per-call token usage for downstream metering. */
  usage: TokenUsage;
}

/**
 * Non-streaming Messages call. Returns the message plus extracted token usage.
 * Any SDK error is normalized via {@link classifyAnthropicError}.
 */
export async function createMessage(
  req: MessageRequest,
): Promise<MessageResult> {
  const client = getAnthropicClient();
  try {
    const message = await client.messages.create(
      buildBody(req, resolveConfig(req.config).maxTokens),
    );
    return { message, usage: extractUsage(message.usage) };
  } catch (err) {
    throw classifyAnthropicError(err);
  }
}

/**
 * Streaming Messages call. Returns the SDK's `MessageStream` — iterate events
 * for tokens, or `await stream.finalMessage()` for the assembled message. Uses
 * the larger streaming token ceiling by default.
 *
 * Errors surface while consuming the stream; use
 * {@link streamMessageToFinal} if you want normalized errors + usage.
 */
export function streamMessage(req: MessageRequest) {
  const client = getAnthropicClient();
  return client.messages.stream(buildBody(req, STREAM_MAX_TOKENS));
}

/**
 * Convenience wrapper that streams to completion and returns the final message
 * plus usage, normalizing any error. Use when you don't need per-token events
 * but still want streaming's timeout resilience.
 */
export async function streamMessageToFinal(
  req: MessageRequest,
): Promise<MessageResult> {
  try {
    const stream = streamMessage(req);
    const message = await stream.finalMessage();
    return { message, usage: extractUsage(message.usage) };
  } catch (err) {
    throw classifyAnthropicError(err);
  }
}
