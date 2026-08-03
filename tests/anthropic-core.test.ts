import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";

import {
  ClaudeApiError,
  classifyAnthropicError,
  isRetryable,
} from "@/lib/anthropic/errors";
import { extractUsage, sumUsage } from "@/lib/anthropic/usage";

// These tests do NOT mock the SDK and never hit the network — they exercise
// pure classification/extraction logic.

describe("usage extraction", () => {
  it("returns the expected shape and totals", () => {
    const usage = extractUsage({
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 10,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: { thinking_tokens: 5 },
      server_tool_use: null,
      service_tier: "standard",
    });

    expect(usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 10,
      thinkingTokens: 5,
      totalInputTokens: 150,
      totalTokens: 170,
    });
  });

  it("defaults nullable fields to zero / null", () => {
    const usage = extractUsage({
      input_tokens: 7,
      output_tokens: 3,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
    });
    expect(usage.cacheReadInputTokens).toBe(0);
    expect(usage.cacheCreationInputTokens).toBe(0);
    expect(usage.thinkingTokens).toBeNull();
    expect(usage.totalInputTokens).toBe(7);
    expect(usage.totalTokens).toBe(10);
  });

  it("sums two usage records", () => {
    const a = extractUsage({
      input_tokens: 10,
      output_tokens: 2,
      cache_read_input_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: { thinking_tokens: 1 },
      server_tool_use: null,
      service_tier: "standard",
    });
    const summed = sumUsage(a, a);
    expect(summed.inputTokens).toBe(20);
    expect(summed.outputTokens).toBe(4);
    expect(summed.thinkingTokens).toBe(2);
    expect(summed.totalTokens).toBe(a.totalTokens * 2);
  });
});

describe("error classification (NF-05)", () => {
  it("classifies 429 as retryable rate_limit with retry-after", () => {
    const err = new Anthropic.RateLimitError(
      429,
      { type: "rate_limit_error" },
      "rate limited",
      new Headers({ "retry-after": "7" }),
    );
    const classified = classifyAnthropicError(err);
    expect(classified).toBeInstanceOf(ClaudeApiError);
    expect(classified.kind).toBe("rate_limit");
    expect(classified.retryable).toBe(true);
    expect(classified.status).toBe(429);
    expect(classified.retryAfterSeconds).toBe(7);
  });

  it("classifies 5xx as retryable server errors", () => {
    const err = new Anthropic.InternalServerError(
      503,
      { type: "api_error" },
      "boom",
      new Headers(),
    );
    const classified = classifyAnthropicError(err);
    expect(classified.kind).toBe("server");
    expect(classified.retryable).toBe(true);
  });

  it("classifies 400 as non-retryable bad_request", () => {
    const err = new Anthropic.BadRequestError(
      400,
      { type: "invalid_request_error" },
      "bad",
      new Headers(),
    );
    const classified = classifyAnthropicError(err);
    expect(classified.kind).toBe("bad_request");
    expect(classified.retryable).toBe(false);
  });

  it("classifies connection errors as retryable", () => {
    const err = new Anthropic.APIConnectionError({ message: "network down" });
    expect(classifyAnthropicError(err).kind).toBe("connection");
    expect(isRetryable(err)).toBe(true);
  });

  it("wraps unknown errors and is idempotent", () => {
    const classified = classifyAnthropicError(new Error("weird"));
    expect(classified.kind).toBe("unknown");
    expect(classifyAnthropicError(classified)).toBe(classified);
  });
});
