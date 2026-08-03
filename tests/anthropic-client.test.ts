import { beforeEach, describe, expect, it, vi } from "vitest";

// Hoisted mock fns so the vi.mock factory can reference them.
const h = vi.hoisted(() => ({
  ctor: vi.fn<(opts: { apiKey?: string; maxRetries?: number }) => void>(),
  create: vi.fn(),
  stream: vi.fn(),
}));

// Mock the SDK: no real client, no network. The constructor records its opts so
// we can assert the API key came from server env (SP-01).
vi.mock("@anthropic-ai/sdk", () => {
  class MockAnthropic {
    messages: { create: typeof h.create; stream: typeof h.stream };
    beta: Record<string, unknown>;
    constructor(opts: { apiKey?: string; maxRetries?: number }) {
      h.ctor(opts);
      this.messages = { create: h.create, stream: h.stream };
      this.beta = {};
    }
  }
  return { default: MockAnthropic };
});

import {
  createMessage,
  getAnthropicClient,
  resetAnthropicClient,
} from "@/lib/anthropic/client";

function fakeMessage() {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "hi" }],
    model: "claude-opus-4-8",
    stop_reason: "end_turn",
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 10,
      output_tokens_details: { thinking_tokens: 5 },
    },
  };
}

describe("shared Anthropic client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAnthropicClient();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
  });

  it("constructs the client with the key from server env (SP-01)", () => {
    getAnthropicClient();
    expect(h.ctor).toHaveBeenCalledTimes(1);
    expect(h.ctor.mock.calls[0][0]).toMatchObject({
      apiKey: "sk-ant-test-key",
      maxRetries: 2,
    });
  });

  it("never reads the key from a NEXT_PUBLIC_ variable", () => {
    process.env.NEXT_PUBLIC_ANTHROPIC_API_KEY = "leaked-to-browser";
    getAnthropicClient();
    expect(h.ctor.mock.calls[0][0].apiKey).toBe("sk-ant-test-key");
  });

  it("caches a single client instance", () => {
    expect(getAnthropicClient()).toBe(getAnthropicClient());
    expect(h.ctor).toHaveBeenCalledTimes(1);
  });

  it("createMessage returns the message and extracted usage", async () => {
    h.create.mockResolvedValue(fakeMessage());

    const { message, usage } = await createMessage({
      messages: [{ role: "user", content: "hello" }],
    });

    expect(message.id).toBe("msg_1");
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

  it("builds the request body from CONFIG defaults (model / thinking / effort)", async () => {
    h.create.mockResolvedValue(fakeMessage());

    await createMessage({
      system: "You are Forge.",
      messages: [{ role: "user", content: "hello" }],
    });

    const body = h.create.mock.calls[0][0];
    expect(body.model).toBe("claude-opus-4-8");
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort: "high" });
    expect(body.max_tokens).toBe(16_000);
    // System prompt cached by default: cache_control on the last block.
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(body.system[0].text).toBe("You are Forge.");
  });

  it("honors per-request config overrides", async () => {
    h.create.mockResolvedValue(fakeMessage());

    await createMessage({
      messages: [{ role: "user", content: "hi" }],
      config: {
        effort: "low",
        thinking: { enabled: false, display: "omitted" },
      },
    });

    const body = h.create.mock.calls[0][0];
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.thinking).toEqual({ type: "disabled" });
  });
});
