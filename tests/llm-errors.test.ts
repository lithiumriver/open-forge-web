import { describe, expect, it } from "vitest";

import { ClaudeApiError } from "@/lib/anthropic";
import { classifyLlmError, LlmApiError } from "@/lib/llm/errors";

describe("classifyLlmError", () => {
  it("returns an existing typed error unchanged (idempotent)", () => {
    const original = new ClaudeApiError("rate_limit", "slow down", {
      status: 429,
    });
    expect(classifyLlmError(original)).toBe(original);
  });

  it("wraps an arbitrary error as kind 'unknown'", () => {
    const wrapped = classifyLlmError(new Error("boom"));
    expect(wrapped).toBeInstanceOf(LlmApiError);
    expect(wrapped.kind).toBe("unknown");
    expect(wrapped.message).toBe("boom");
  });
});
