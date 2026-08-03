import { afterEach, describe, expect, it } from "vitest";

import { getLlmProvider, resetLlmProvider } from "@/lib/llm";

describe("getLlmProvider", () => {
  const saved = process.env.LLM_PROVIDER;
  afterEach(() => {
    if (saved === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = saved;
    resetLlmProvider();
  });

  it("selects the anthropic adapter", () => {
    process.env.LLM_PROVIDER = "anthropic";
    resetLlmProvider();
    expect(getLlmProvider().id).toBe("anthropic");
  });

  it("selects the openai-compatible adapter", () => {
    process.env.LLM_PROVIDER = "openai-compatible";
    resetLlmProvider();
    expect(getLlmProvider().id).toBe("openai-compatible");
  });

  it("throws on an unset provider", () => {
    delete process.env.LLM_PROVIDER;
    resetLlmProvider();
    expect(() => getLlmProvider()).toThrow(/LLM_PROVIDER/);
  });
});
