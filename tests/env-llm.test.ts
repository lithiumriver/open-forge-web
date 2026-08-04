import { afterEach, beforeEach, describe, expect, it } from "vitest";

// serverEnv reads process.env lazily on each access, so we can mutate env per test.
import { serverEnv } from "@/lib/env";

const KEYS = [
  "LLM_PROVIDER",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_MODEL",
] as const;

describe("serverEnv LLM provider selection", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("returns a valid provider", () => {
    process.env.LLM_PROVIDER = "openai-compatible";
    expect(serverEnv.LLM_PROVIDER).toBe("openai-compatible");
  });

  it("throws when LLM_PROVIDER is unset", () => {
    delete process.env.LLM_PROVIDER;
    expect(() => serverEnv.LLM_PROVIDER).toThrow(/LLM_PROVIDER/);
  });

  it("throws on an unknown provider value", () => {
    process.env.LLM_PROVIDER = "bedrock";
    expect(() => serverEnv.LLM_PROVIDER).toThrow(/anthropic|openai-compatible/);
  });

  it("exposes OpenAI-compatible settings", () => {
    process.env.OPENAI_BASE_URL = "http://localhost:11434/v1";
    process.env.OPENAI_API_KEY = "ollama";
    process.env.OPENAI_MODEL = "llama3.1:70b";
    expect(serverEnv.OPENAI_BASE_URL).toBe("http://localhost:11434/v1");
    expect(serverEnv.OPENAI_API_KEY).toBe("ollama");
    expect(serverEnv.OPENAI_MODEL).toBe("llama3.1:70b");
  });

  it("throws when OPENAI_BASE_URL is required but unset", () => {
    delete process.env.OPENAI_BASE_URL;
    expect(() => serverEnv.OPENAI_BASE_URL).toThrow(/OPENAI_BASE_URL/);
  });
});
