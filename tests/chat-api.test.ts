import Anthropic from "@anthropic-ai/sdk";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PRD Chat — `POST /api/chat` (PRD-FR-01/02, NF-02, NF-05).
 *
 * Covers the route's contract end-to-end with the Anthropic STREAM mocked (no
 * network) and Prisma mocked (no DB):
 *   - it STREAMS (chunked SSE frames, not one blob) — NF-02;
 *   - turns persist in order, and usage is metered per user on completion;
 *   - an over-limit user is HARD-BLOCKED (429) before any Anthropic call;
 *   - a non-owner gets 404 and never reaches the model;
 *   - STREAM RECOVERY: an aborted or failed stream leaves no orphan/duplicate
 *     assistant turn, and the next turn still works.
 */

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

const db = vi.hoisted(() => ({
  projectFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  usageAggregate: vi.fn(),
  usageCreate: vi.fn(),
  messageCreate: vi.fn(),
  messageFindFirst: vi.fn(),
  messageFindMany: vi.fn(),
  messageDeleteMany: vi.fn(),
}));
vi.mock("@/lib/db", () => {
  const message = {
    create: db.messageCreate,
    findFirst: db.messageFindFirst,
    findMany: db.messageFindMany,
    deleteMany: db.messageDeleteMany,
  };
  return {
    prisma: {
      project: { findFirst: db.projectFindFirst },
      user: { findUnique: db.userFindUnique },
      usage: { aggregate: db.usageAggregate, create: db.usageCreate },
      message,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ message }),
    },
  };
});

// Mock ONLY the provider's streaming seam — the rest of lib/llm (typed error
// handling via classifyLlmError, which delegates to the real Anthropic
// classifier) stays real, so NF-05 classification is the production code path.
const sdk = vi.hoisted(() => ({ streamMessage: vi.fn() }));
vi.mock("@/lib/llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm")>();
  return {
    ...actual,
    getLlmProvider: () => ({
      id: "anthropic" as const,
      streamMessage: sdk.streamMessage,
      createMessage: vi.fn(),
    }),
  };
});

import { POST as chatRoute } from "@/app/api/chat/route";
import { loadForgeSkill } from "@/lib/forge";

const USER_A = { user: { id: "user-a", email: "a@acme.com", isAdmin: false } };
const PROJECT_ID = "11111111-1111-1111-1111-111111111111";

const projectRow = {
  id: PROJECT_ID,
  userId: "user-a",
  title: "Forge Web",
  status: "draft",
  errorMessage: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
};

const userTurnRow = {
  id: "00000000-0000-7000-8000-000000000001",
  projectId: PROJECT_ID,
  role: "user" as const,
  content: "Build a PRD assistant",
  complete: true,
  clientTurnId: null,
  createdAt: new Date("2026-01-01T00:00:01Z"),
};

/** A neutral `LlmMessage` (shape produced by `lib/llm`'s provider adapters). */
function finalMessage(text: string) {
  return {
    id: "msg_1",
    model: "claude-opus-4-8",
    stopReason: "end_turn",
    text,
    usage: {
      inputTokens: 120,
      outputTokens: 30,
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 0,
      thinkingTokens: null,
      totalInputTokens: 1_020,
      totalTokens: 1_050,
    },
  };
}

/** A mocked `LlmStream`: async-iterable of `text_delta` events + `finalMessage()` + `abort()`. */
function mockStream(chunks: string[], opts: { gate?: Promise<void> } = {}) {
  const abort = vi.fn();
  return {
    abort,
    finalMessage: vi.fn(async () => finalMessage(chunks.join(""))),
    async *[Symbol.asyncIterator]() {
      for (const [i, text] of chunks.entries()) {
        // Suspend mid-stream (after the first delta) so a test can abort/fail it.
        if (i === 1 && opts.gate) {
          await opts.gate;
        }
        yield { type: "text_delta" as const, text };
      }
    },
  };
}

function post(body: unknown, init: { signal?: AbortSignal } = {}): NextRequest {
  return new NextRequest("http://localhost/api/chat", {
    method: "POST",
    body: JSON.stringify(body),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

/** Drain an SSE body into the individual chunks the server enqueued. */
async function readChunks(res: Response): Promise<string[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(decoder.decode(value));
  }
  return chunks;
}

const sseEvents = (chunks: string[]) =>
  chunks
    .join("")
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const [event, data] = frame.split("\n");
      return {
        event: event.replace("event: ", ""),
        data: JSON.parse(data.replace("data: ", "")) as Record<string, unknown>,
      };
    });

describe("POST /api/chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
    authMock.mockResolvedValue(USER_A);
    db.projectFindFirst.mockResolvedValue(projectRow);
    // Unlimited by default; no usage recorded yet.
    db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: null });
    db.usageAggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: {} });
    db.messageDeleteMany.mockResolvedValue({ count: 0 });
    db.messageFindFirst.mockResolvedValue(null);
    db.messageCreate.mockImplementation(async ({ data }) => ({
      id: "generated-id",
      clientTurnId: null,
      createdAt: new Date(),
      ...data,
    }));
    db.messageFindMany.mockResolvedValue([userTurnRow]);
    db.usageCreate.mockImplementation(async ({ data }) => ({
      id: "usage-1",
      ...data,
    }));
  });

  it("401s an unauthenticated caller and never calls Anthropic", async () => {
    authMock.mockResolvedValue(null);

    const res = await chatRoute(post({ projectId: PROJECT_ID, content: "hi" }));

    expect(res.status).toBe(401);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
  });

  it("404s a project owned by someone else and never calls Anthropic", async () => {
    db.projectFindFirst.mockResolvedValue(null); // owner-scoped lookup misses

    const res = await chatRoute(post({ projectId: PROJECT_ID, content: "hi" }));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { message: "Project not found", code: "NOT_FOUND" },
    });
    expect(sdk.streamMessage).not.toHaveBeenCalled();
    expect(db.messageCreate).not.toHaveBeenCalled();
  });

  it("400s an empty turn", async () => {
    const res = await chatRoute(
      post({ projectId: PROJECT_ID, content: "   " }),
    );

    expect(res.status).toBe(400);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
  });

  it("HARD-BLOCKS an over-limit user with 429 BEFORE any Anthropic call (ADMIN-FR-03)", async () => {
    db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: 1_000 });
    db.usageAggregate.mockResolvedValue({
      _count: { _all: 3 },
      _sum: { totalTokens: 1_200 },
    });

    const res = await chatRoute(post({ projectId: PROJECT_ID, content: "hi" }));

    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("USAGE_LIMIT_EXCEEDED");
    // Not a token generated, and no dangling user turn left in the thread.
    expect(sdk.streamMessage).not.toHaveBeenCalled();
    expect(db.messageCreate).not.toHaveBeenCalled();
  });

  it("STREAMS the turn (chunked SSE, not one blob) and persists + meters on completion", async () => {
    sdk.streamMessage.mockReturnValue(
      mockStream(["What ", "problem ", "does it solve?"]),
    );

    const res = await chatRoute(
      post({ projectId: PROJECT_ID, content: "Build a PRD assistant" }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );

    const chunks = await readChunks(res);
    // NF-02: the tokens arrived as SEPARATE frames as they were produced.
    expect(chunks.length).toBeGreaterThan(1);

    const events = sseEvents(chunks);
    expect(
      events.filter((e) => e.event === "delta").map((e) => e.data.text),
    ).toEqual(["What ", "problem ", "does it solve?"]);
    const done = events.at(-1)!;
    expect(done.event).toBe("done");
    expect(done.data.messageId).toBe("msg_1");

    // Prompt: the verbatim skill, prompt-cached, plus the persisted thread.
    const req = sdk.streamMessage.mock.calls[0][0];
    expect(req.system).toBe(loadForgeSkill("forge-build-prd"));
    expect(req.cacheSystemPrompt).toBe(true);
    expect(req.messages).toEqual([
      { role: "user", content: "Build a PRD assistant" },
    ]);

    // Turns persisted in order: the user turn up front, the assistant turn at the
    // END of the stream (one write, complete).
    expect(db.messageCreate).toHaveBeenCalledTimes(2);
    expect(db.messageCreate.mock.calls[0][0].data).toMatchObject({
      projectId: PROJECT_ID,
      role: "user",
      content: "Build a PRD assistant",
      complete: true,
    });
    expect(db.messageCreate.mock.calls[1][0].data).toMatchObject({
      projectId: PROJECT_ID,
      role: "assistant",
      content: "What problem does it solve?",
      complete: true,
    });

    // Usage metered to the acting user, from the final message.
    expect(db.usageCreate).toHaveBeenCalledTimes(1);
    expect(db.usageCreate.mock.calls[0][0].data).toMatchObject({
      userId: "user-a",
      kind: "chat",
      model: "claude-opus-4-8",
      inputTokens: 120,
      outputTokens: 30,
      cacheReadInputTokens: 900,
      totalTokens: 1_050,
    });
  });

  it("surfaces an Anthropic 429 as a typed `error` frame and meters nothing (NF-05)", async () => {
    sdk.streamMessage.mockImplementation(() => {
      throw new Anthropic.RateLimitError(
        429,
        {
          type: "error",
          error: { type: "rate_limit_error", message: "slow down" },
        },
        "Rate limited",
        new Headers({ "retry-after": "12" }),
      );
    });

    const res = await chatRoute(post({ projectId: PROJECT_ID, content: "hi" }));

    // Headers are already on the wire, so the failure is a typed FRAME.
    expect(res.status).toBe(200);
    const events = sseEvents(await readChunks(res));
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("error");
    expect(events[0].data).toMatchObject({
      code: "rate_limit",
      retryable: true,
      status: 429,
    });

    // No assistant turn, no metering: the generation never completed.
    expect(db.messageCreate).toHaveBeenCalledTimes(1); // the user turn only
    expect(db.usageCreate).not.toHaveBeenCalled();
  });

  describe("stream recovery (feature §6 scenario #5)", () => {
    it("a DROPPED stream leaves no orphan/duplicate assistant turn — only an inert partial", async () => {
      let failStream!: (err: unknown) => void;
      const gate = new Promise<void>((_, reject) => {
        failStream = reject;
      });
      const stream = mockStream(["Half ", "an answer"], { gate });
      stream.abort.mockImplementation(() =>
        failStream(new Error("Request was aborted.")),
      );
      sdk.streamMessage.mockReturnValue(stream);

      const ctrl = new AbortController();
      const res = await chatRoute(
        post({ projectId: PROJECT_ID, content: "hi" }, { signal: ctrl.signal }),
      );

      // Read the first delta, then the client disappears mid-stream.
      const reader = res.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first).toContain("Half ");
      ctrl.abort();
      await reader.read().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 20));

      // The upstream generation was aborted with the client — no tokens into the void.
      expect(stream.abort).toHaveBeenCalled();

      // Exactly TWO writes: the user turn, and the partial — flagged INCOMPLETE, so
      // it is never replayed into the model's context and the next turn prunes it.
      // No complete assistant turn was written, so the thread is not corrupt.
      expect(db.messageCreate).toHaveBeenCalledTimes(2);
      const partial = db.messageCreate.mock.calls[1][0].data;
      expect(partial).toMatchObject({
        role: "assistant",
        content: "Half ",
        complete: false,
      });
      const completeAssistantWrites = db.messageCreate.mock.calls.filter(
        (call) => call[0].data.role === "assistant" && call[0].data.complete,
      );
      expect(completeAssistantWrites).toHaveLength(0);

      // Nothing metered — the generation never completed.
      expect(db.usageCreate).not.toHaveBeenCalled();
    });

    it("the NEXT turn prunes the partial and still works", async () => {
      sdk.streamMessage.mockReturnValue(mockStream(["A ", "fresh ", "answer"]));

      const res = await chatRoute(
        post({ projectId: PROJECT_ID, content: "try again" }),
      );
      const events = sseEvents(await readChunks(res));

      // The dropped stream's partial is deleted as part of appending the new turn.
      expect(db.messageDeleteMany).toHaveBeenCalledWith({
        where: { projectId: PROJECT_ID, complete: false },
      });
      expect(events.at(-1)!.event).toBe("done");
      expect(db.messageCreate.mock.calls[1][0].data).toMatchObject({
        role: "assistant",
        content: "A fresh answer",
        complete: true,
      });
    });

    it("a retried turn (same clientTurnId) REUSES its user turn instead of duplicating it", async () => {
      const clientTurnId = "22222222-2222-4222-8222-222222222222";
      db.messageFindFirst.mockResolvedValue({ ...userTurnRow, clientTurnId });
      sdk.streamMessage.mockReturnValue(mockStream(["ok"]));

      const res = await chatRoute(
        post({
          projectId: PROJECT_ID,
          content: "Build a PRD assistant",
          clientTurnId,
        }),
      );
      await readChunks(res);

      // Only ONE write this time: the assistant turn. The user turn was reused.
      const userWrites = db.messageCreate.mock.calls.filter(
        (call) => call[0].data.role === "user",
      );
      expect(userWrites).toHaveLength(0);
      // Anything the failed attempt wrote after that user turn is dropped, so the
      // retry re-runs the turn rather than stacking a second answer onto it.
      expect(db.messageDeleteMany).toHaveBeenCalledWith({
        where: {
          projectId: PROJECT_ID,
          createdAt: { gt: userTurnRow.createdAt },
        },
      });
    });
  });
});
