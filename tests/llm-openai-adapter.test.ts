import { beforeEach, describe, expect, it, vi } from "vitest";

// `createMock`/`FakeAPIError` must be created inside `vi.hoisted()`: vitest
// hoists `vi.mock` factories (and, per ESM evaluation order, the static
// imports below that transitively trigger them) above this file's own
// top-level `const`/`class` statements, so referencing plain top-level
// declarations from the factory throws a TDZ ReferenceError. The existing
// `tests/llm-anthropic-adapter.test.ts` uses the same `vi.hoisted()` pattern
// for its mock.
const {
  createMock,
  FakeAPIError,
  FakeAPIConnectionError,
  FakeAPIConnectionTimeoutError,
} = vi.hoisted(() => {
  const createMock = vi.fn();
  class FakeAPIError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  // Mirrors the real SDK's hierarchy: APIConnectionError carries no status,
  // and APIConnectionTimeoutError extends it — so an implementation that
  // checks the base class first would misclassify a timeout as a plain
  // connection error.
  class FakeAPIConnectionError extends Error {
    status: undefined = undefined;
  }
  class FakeAPIConnectionTimeoutError extends FakeAPIConnectionError {}
  return {
    createMock,
    FakeAPIError,
    FakeAPIConnectionError,
    FakeAPIConnectionTimeoutError,
  };
});
vi.mock("openai", () => {
  class OpenAI {
    chat = { completions: { create: createMock } };
    constructor(_opts: unknown) {}
  }
  // The adapter reads OpenAI.APIError / APIConnectionError /
  // APIConnectionTimeoutError for classification.
  (OpenAI as unknown as { APIError: unknown }).APIError = FakeAPIError;
  (OpenAI as unknown as { APIConnectionError: unknown }).APIConnectionError =
    FakeAPIConnectionError;
  (
    OpenAI as unknown as { APIConnectionTimeoutError: unknown }
  ).APIConnectionTimeoutError = FakeAPIConnectionTimeoutError;
  return {
    default: OpenAI,
    APIError: FakeAPIError,
    APIConnectionError: FakeAPIConnectionError,
    APIConnectionTimeoutError: FakeAPIConnectionTimeoutError,
  };
});

// Provide env so serverEnv getters resolve.
process.env.OPENAI_BASE_URL = "http://localhost:11434/v1";
process.env.OPENAI_API_KEY = "ollama";
process.env.OPENAI_MODEL = "test-model";

import {
  openAiCompatibleProvider,
  resetOpenAiClient,
} from "@/lib/llm/providers/openai-compatible";

function fakeChatStream() {
  const chunks = [
    {
      id: "cc_1",
      model: "test-model",
      choices: [{ delta: { content: "Hel" }, finish_reason: null }],
    },
    {
      id: "cc_1",
      model: "test-model",
      choices: [{ delta: { content: "lo" }, finish_reason: "stop" }],
    },
    {
      id: "cc_1",
      model: "test-model",
      choices: [{ delta: {}, finish_reason: null }],
      usage: { prompt_tokens: 7, completion_tokens: 2 },
    },
  ];
  return {
    controller: { abort: vi.fn() },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
}

describe("openAiCompatibleProvider", () => {
  beforeEach(() => {
    createMock.mockReset();
    resetOpenAiClient();
  });

  it("streams text deltas and assembles the final message + usage", async () => {
    createMock.mockResolvedValue(fakeChatStream());
    const stream = openAiCompatibleProvider.streamMessage({
      messages: [{ role: "user", content: "hi" }],
    });
    const texts: string[] = [];
    for await (const ev of stream)
      if (ev.type === "text_delta") texts.push(ev.text);
    expect(texts).toEqual(["Hel", "lo"]);
    const msg = await stream.finalMessage();
    expect(msg.text).toBe("Hello");
    expect(msg.model).toBe("test-model");
    expect(msg.stopReason).toBe("stop");
    expect(msg.usage.inputTokens).toBe(7);
    expect(msg.usage.outputTokens).toBe(2);
    expect(msg.usage.cacheReadInputTokens).toBe(0);
    expect(msg.usage.totalTokens).toBe(9);
  });

  it("prepends the system prompt as a system message", async () => {
    createMock.mockResolvedValue(fakeChatStream());
    const stream = openAiCompatibleProvider.streamMessage({
      system: "You are a PRD author.",
      messages: [{ role: "user", content: "hi" }],
    });
    await stream.finalMessage();
    const body = createMock.mock.calls[0][0];
    expect(body.messages[0]).toEqual({
      role: "system",
      content: "You are a PRD author.",
    });
    expect(body.model).toBe("test-model");
    expect(body.stream).toBe(true);
  });

  it("rejects tool use with a bad_request LlmApiError", () => {
    expect(() =>
      openAiCompatibleProvider.streamMessage({
        messages: [{ role: "user", content: "hi" }],
        tools: [
          { name: "x", description: "", input_schema: { type: "object" } },
        ] as never,
      }),
    ).toThrow(/tools/i);
  });

  it("classifies a 429 as rate_limit", async () => {
    createMock.mockRejectedValue(new FakeAPIError(429, "rate limited"));
    const stream = openAiCompatibleProvider.streamMessage({
      messages: [{ role: "user", content: "hi" }],
    });
    await expect(stream.finalMessage()).rejects.toMatchObject({
      kind: "rate_limit",
      retryable: true,
    });
  });

  it("classifies an APIConnectionError as connection (retryable)", async () => {
    createMock.mockRejectedValue(new FakeAPIConnectionError("fetch failed"));
    const stream = openAiCompatibleProvider.streamMessage({
      messages: [{ role: "user", content: "hi" }],
    });
    await expect(stream.finalMessage()).rejects.toMatchObject({
      kind: "connection",
      retryable: true,
    });
  });

  it("classifies an APIConnectionTimeoutError as timeout (retryable), not connection", async () => {
    // APIConnectionTimeoutError extends APIConnectionError, so a
    // wrong-order classifier (base class checked first) would misreport
    // this as "connection" — assert the exact kind to catch that.
    createMock.mockRejectedValue(
      new FakeAPIConnectionTimeoutError("timed out"),
    );
    const stream = openAiCompatibleProvider.streamMessage({
      messages: [{ role: "user", content: "hi" }],
    });
    await expect(stream.finalMessage()).rejects.toMatchObject({
      kind: "timeout",
      retryable: true,
    });
  });

  it("does not double-drain the SDK stream: iterating fully then calling finalMessage() still returns the full text and usage", async () => {
    // Guards against a naive implementation where both the async iterator and
    // finalMessage() independently start/consume the SDK stream — an SDK
    // stream can only be iterated once, so a double-drain would either throw
    // or silently return an empty/partial second read.
    createMock.mockResolvedValue(fakeChatStream());
    const stream = openAiCompatibleProvider.streamMessage({
      messages: [{ role: "user", content: "hi" }],
    });

    const texts: string[] = [];
    for await (const ev of stream) {
      if (ev.type === "text_delta") texts.push(ev.text);
    }
    expect(texts.join("")).toBe("Hello");

    const msg = await stream.finalMessage();
    expect(msg.text).toBe("Hello");
    expect(msg.model).toBe("test-model");
    expect(msg.stopReason).toBe("stop");
    expect(msg.usage.inputTokens).toBe(7);
    expect(msg.usage.outputTokens).toBe(2);
    expect(msg.usage.totalTokens).toBe(9);

    // The SDK's create() must be invoked exactly once — one request, drained once.
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});
