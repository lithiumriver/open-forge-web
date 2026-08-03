import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PRD Chat — prompt assembly (PRD-FR-02).
 *
 * Proves the two properties the whole feature rests on:
 *   1. the system prompt is the `forge-build-prd` markdown VERBATIM — byte-identical
 *      to the vendored file, nothing prepended, appended, trimmed or templated; and
 *   2. the prompt-cache breakpoint (`cache_control`) actually lands on it in the
 *      request the SDK receives, with the volatile conversation AFTER that prefix.
 *
 * The Anthropic SDK is mocked — no client, no network.
 */

const h = vi.hoisted(() => ({ stream: vi.fn(), create: vi.fn() }));

vi.mock("@anthropic-ai/sdk", () => {
  class MockAnthropic {
    messages: { create: typeof h.create; stream: typeof h.stream };
    beta: Record<string, unknown>;
    constructor() {
      this.messages = { create: h.create, stream: h.stream };
      this.beta = {};
    }
  }
  return { default: MockAnthropic };
});

import { resetAnthropicClient, streamMessage } from "@/lib/anthropic";
import {
  buildChatRequest,
  CHAT_SYSTEM_SKILL,
  chatSystemPrompt,
} from "@/lib/chat";
import type { ChatTurn } from "@/lib/chat";
import { forgeSkillPath, loadForgeSkill } from "@/lib/forge";

const turn = (over: Partial<ChatTurn>): ChatTurn => ({
  id: "00000000-0000-7000-8000-000000000001",
  projectId: "11111111-1111-1111-1111-111111111111",
  role: "user",
  content: "hi",
  complete: true,
  clientTurnId: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  ...over,
});

describe("PRD chat prompt assembly", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAnthropicClient();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
  });

  it("uses the forge-build-prd skill (PRD-FR-02)", () => {
    expect(CHAT_SYSTEM_SKILL).toBe("forge-build-prd");
  });

  it("system prompt is the skill markdown VERBATIM (byte-identical to the file)", () => {
    const onDisk = readFileSync(forgeSkillPath("forge-build-prd"));
    const system = chatSystemPrompt();

    // Same string as the loader, and the same BYTES as the vendored file.
    expect(system).toBe(loadForgeSkill("forge-build-prd"));
    expect(Buffer.from(system, "utf8").equals(onDisk)).toBe(true);
    expect(system.length).toBeGreaterThan(500);
  });

  it("buildChatRequest passes the verbatim skill as `system` and asks for it to be cached", () => {
    const req = buildChatRequest([turn({ content: "an idea" })]);

    expect(req.system).toBe(loadForgeSkill("forge-build-prd"));
    expect(req.cacheSystemPrompt).toBe(true);
  });

  it("sets the cache_control breakpoint on the system prompt in the SDK request", () => {
    h.stream.mockReturnValue({ finalMessage: vi.fn(), abort: vi.fn() });

    streamMessage(buildChatRequest([turn({ content: "an idea" })]));

    const body = h.stream.mock.calls[0][0] as {
      system: { type: string; text: string; cache_control?: unknown }[];
      messages: { role: string; content: string }[];
    };

    expect(body.system).toEqual([
      {
        type: "text",
        text: loadForgeSkill("forge-build-prd"),
        cache_control: { type: "ephemeral" },
      },
    ]);
    // The volatile part (the conversation) sits AFTER the cached prefix.
    expect(body.messages).toEqual([{ role: "user", content: "an idea" }]);
  });

  it("replays the thread in order and never feeds an INCOMPLETE turn to the model", () => {
    const req = buildChatRequest([
      turn({ id: "a", role: "user", content: "first" }),
      turn({ id: "b", role: "assistant", content: "a question" }),
      // The partial remains of a dropped stream — must never reach the model.
      turn({
        id: "c",
        role: "assistant",
        content: "half a th",
        complete: false,
      }),
      turn({ id: "d", role: "user", content: "an answer" }),
    ]);

    expect(req.messages).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "a question" },
      { role: "user", content: "an answer" },
    ]);
  });
});
