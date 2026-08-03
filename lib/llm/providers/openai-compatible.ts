import "server-only";

import OpenAI from "openai";

import {
  ClaudeApiError,
  STREAM_MAX_TOKENS,
  type TokenUsage,
} from "@/lib/anthropic";
import { serverEnv } from "@/lib/env";

import type { LlmMessage, LlmProvider, LlmRequest, LlmStream } from "../types";

let cachedClient: OpenAI | undefined;

function getClient(): OpenAI {
  if (!cachedClient) {
    cachedClient = new OpenAI({
      baseURL: serverEnv.OPENAI_BASE_URL,
      apiKey: serverEnv.OPENAI_API_KEY,
      maxRetries: 2,
    });
  }
  return cachedClient;
}

/** Test-only reset so the mocked SDK client does not leak between tests. */
export function resetOpenAiClient(): void {
  cachedClient = undefined;
}

/** Flatten a neutral system prompt (string or Anthropic text blocks) to a string. */
function systemText(system: LlmRequest["system"]): string | undefined {
  if (system === undefined) return undefined;
  if (typeof system === "string") return system;
  return system.map((b) => b.text).join("\n");
}

/** Convert Anthropic-shaped (text-only) messages to OpenAI chat messages. */
function toOpenAiMessages(
  req: LlmRequest,
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const out: Array<{ role: "system" | "user" | "assistant"; content: string }> =
    [];
  const sys = systemText(req.system);
  if (sys !== undefined) out.push({ role: "system", content: sys });

  for (const m of req.messages) {
    const content =
      typeof m.content === "string"
        ? m.content
        : m.content
            .map((block) => {
              if (block.type === "text") return block.text;
              throw new ClaudeApiError(
                "bad_request",
                `openai-compatible provider supports text content only (got "${block.type}").`,
              );
            })
            .join("");
    out.push({ role: m.role as "user" | "assistant", content });
  }
  return out;
}

/**
 * Map OpenAI usage to the canonical TokenUsage (no cache concept upstream).
 *
 * `usage` is undefined whenever the endpoint never emits a final usage
 * chunk — some local runners silently ignore `stream_options.include_usage`
 * (set below in `streamMessage`). Rather than crash, we record zero usage:
 * a deliberate graceful-degradation choice so a non-conformant backend still
 * completes the request, just without token accounting.
 */
function toTokenUsage(
  usage: { prompt_tokens?: number; completion_tokens?: number } | undefined,
): TokenUsage {
  const inputTokens = usage?.prompt_tokens ?? 0;
  const outputTokens = usage?.completion_tokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    thinkingTokens: null,
    totalInputTokens: inputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

const STATUS_KIND: Record<number, ClaudeApiError["kind"]> = {
  429: "rate_limit",
  401: "authentication",
  403: "permission",
  404: "not_found",
  400: "bad_request",
  422: "bad_request",
};

function classifyOpenAiError(err: unknown): ClaudeApiError {
  if (err instanceof ClaudeApiError) return err;
  // Connection/timeout errors carry `status === undefined` and would
  // otherwise fall through to "unknown" (non-retryable) below. Check
  // APIConnectionTimeoutError FIRST — it extends APIConnectionError, so the
  // reverse order would misclassify timeouts as plain connection failures.
  // Mirrors `classifyAnthropicError` in lib/anthropic/errors.ts, keeping both
  // adapters' errors classified into the same ClaudeErrorKind set.
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return new ClaudeApiError("timeout", err.message, { cause: err });
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return new ClaudeApiError("connection", err.message, { cause: err });
  }
  if (err instanceof OpenAI.APIError) {
    const status = err.status as number | undefined;
    const kind =
      (status !== undefined && STATUS_KIND[status]) ||
      (status !== undefined && status >= 500 ? "server" : "unknown");
    return new ClaudeApiError(kind, err.message, { status, cause: err });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new ClaudeApiError("unknown", message, { cause: err });
}

function buildBody(req: LlmRequest) {
  if (req.tools && req.tools.length > 0) {
    throw new ClaudeApiError(
      "bad_request",
      "openai-compatible provider does not support tools.",
    );
  }
  return {
    model: req.config?.model ?? serverEnv.OPENAI_MODEL,
    messages: toOpenAiMessages(req),
    max_tokens: req.config?.maxTokens ?? STREAM_MAX_TOKENS,
  };
}

/** Mutable accumulator the single drain writes into; read by finalMessage(). */
interface DrainState {
  id: string;
  model: string;
  stopReason: string | null;
  text: string;
  usage: TokenUsage;
}

export const openAiCompatibleProvider: LlmProvider = {
  id: "openai-compatible",

  async createMessage(req) {
    try {
      const res = await getClient().chat.completions.create({
        ...buildBody(req),
        stream: false,
      });
      const choice = res.choices[0];
      const message: LlmMessage = {
        id: res.id,
        model: res.model,
        stopReason: choice?.finish_reason ?? null,
        text: choice?.message?.content ?? "",
        usage: toTokenUsage(res.usage),
      };
      return { message, usage: message.usage };
    } catch (err) {
      throw classifyOpenAiError(err);
    }
  },

  streamMessage(req): LlmStream {
    const body = buildBody(req); // may throw (tools) synchronously — matches anthropic adapter timing
    const controller = new AbortController();

    const state: DrainState = {
      id: "",
      model: req.config?.model ?? serverEnv.OPENAI_MODEL,
      stopReason: null,
      text: "",
      usage: toTokenUsage(undefined),
    };

    // Single-drain design: an async generator's body runs AT MOST ONCE no
    // matter how many times it is pulled from, and — critically — once it
    // has run to completion, further `.next()` calls resolve immediately
    // with `{ done: true }` WITHOUT re-executing the body (this is a
    // language guarantee, not something we have to build). So the SDK
    // request is started lazily on first pull (from either consumer) and is
    // iterated exactly once, ever; `rawDrain` is memoized in `sharedDrain`
    // and shared between the async iterator and `finalMessage()`.
    //
    // This matters because a raw SDK stream can only be consumed once, and
    // real consumers (`lib/chat/stream.ts`, `lib/prd/generate.ts`,
    // `lib/pipeline/generate.ts`) do `for await (...) {}` followed by
    // `await stream.finalMessage()` on the SAME stream object — and
    // `finalMessage()` alone (no iteration) must also work.
    async function* rawDrain(): AsyncGenerator<
      { type: "text_delta"; text: string },
      void,
      undefined
    > {
      try {
        const sdkStream = await getClient().chat.completions.create(
          { ...body, stream: true, stream_options: { include_usage: true } },
          { signal: controller.signal },
        );
        for await (const chunk of sdkStream) {
          if (chunk.id) state.id = chunk.id;
          if (chunk.model) state.model = chunk.model;
          if (chunk.usage) state.usage = toTokenUsage(chunk.usage);
          const choice = chunk.choices?.[0];
          if (choice?.finish_reason) state.stopReason = choice.finish_reason;
          const delta = choice?.delta?.content;
          if (delta) {
            state.text += delta;
            yield { type: "text_delta", text: delta };
          }
        }
      } catch (err) {
        throw classifyOpenAiError(err);
      }
    }

    let sharedDrain: ReturnType<typeof rawDrain> | undefined;
    const drain = () => (sharedDrain ??= rawDrain());

    return {
      // Returns the SAME shared generator every time: whichever consumer
      // pulls first (the `for await` below, or `finalMessage`'s internal
      // drain) advances it; the other resumes from wherever it left off
      // (or — if it already ran to completion — resolves instantly).
      [Symbol.asyncIterator]() {
        return drain();
      },
      async finalMessage() {
        // Pull (or finish pulling) the shared generator; discard values —
        // `state` was already populated as a side effect of iteration,
        // whether that happened here or via an earlier `for await`.
        for await (const _event of drain()) {
          // no-op: side effects land in `state`.
        }
        return {
          id: state.id,
          model: state.model,
          stopReason: state.stopReason,
          text: state.text,
          usage: state.usage,
        };
      },
      abort() {
        controller.abort();
      },
    };
  },
};
