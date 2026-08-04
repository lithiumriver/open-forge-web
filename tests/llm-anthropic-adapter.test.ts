import { beforeEach, describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/anthropic", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/anthropic")>();
  return { ...actual, streamMessage: streamMock };
});

import { anthropicProvider } from "@/lib/llm/providers/anthropic";

function fakeAnthropicStream() {
  const events = [
    { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } },
    { type: "message_stop" },
  ];
  return {
    async *[Symbol.asyncIterator]() {
      for (const e of events) yield e;
    },
    finalMessage: async () => ({
      id: "msg_1",
      model: "claude-opus-4-8",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Hello" }],
      usage: { input_tokens: 10, output_tokens: 2 },
    }),
    abort: vi.fn(),
  };
}

describe("anthropicProvider.streamMessage", () => {
  beforeEach(() => streamMock.mockReset());

  it("maps SDK text deltas to neutral text_delta events", async () => {
    streamMock.mockReturnValue(fakeAnthropicStream());
    const stream = anthropicProvider.streamMessage({ messages: [] });
    const texts: string[] = [];
    for await (const ev of stream)
      if (ev.type === "text_delta") texts.push(ev.text);
    expect(texts).toEqual(["Hel", "lo"]);
  });

  it("finalMessage returns a neutral LlmMessage with assembled text + usage", async () => {
    streamMock.mockReturnValue(fakeAnthropicStream());
    const stream = anthropicProvider.streamMessage({ messages: [] });
    const msg = await stream.finalMessage();
    expect(msg.id).toBe("msg_1");
    expect(msg.model).toBe("claude-opus-4-8");
    expect(msg.stopReason).toBe("end_turn");
    expect(msg.text).toBe("Hello");
    expect(msg.usage.totalTokens).toBe(12);
  });

  it("exposes provider id 'anthropic'", () => {
    expect(anthropicProvider.id).toBe("anthropic");
  });
});
