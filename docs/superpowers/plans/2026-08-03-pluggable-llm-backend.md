# Pluggable LLM Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an operator run Forge Web against a non-Claude, OpenAI-compatible model (local or cloud) instead of the Anthropic Messages API, chosen once per deployment via env.

**Architecture:** Introduce a provider-neutral façade `lib/llm/` that the app's streamers and metering talk to. Behind it sit two adapters implementing one `LlmProvider` interface: an **anthropic** adapter that wraps today's `lib/anthropic` client unchanged, and an **openai-compatible** adapter using the `openai` SDK against a configurable base URL. A factory selects one from `LLM_PROVIDER`. Claude-only knobs (prompt caching / thinking / effort) are honored by the anthropic adapter and silently ignored by the openai adapter.

**Tech Stack:** Next.js 16 (App Router), TypeScript (strict), `@anthropic-ai/sdk`, `openai` (new), Vitest, Prisma 7 + Postgres.

## Global Constraints

- **`server-only`:** every file under `lib/llm/` and every module it imports starts with `import "server-only";`. The SDK/keys must never reach a Client Component.
- **CI gates (all must pass):** `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run build`, and tests with `RUN_DB_TESTS=1`. A green `npm test` alone is **not** sufficient. Run `npm run format:check` before every commit (or `npx prettier --write <files>`).
- **Provider is always explicit:** `LLM_PROVIDER` is required — there is no default. Unknown/missing value → a specific thrown error.
- **Env validation is lazy:** add getters to `lib/env.ts` using the existing `required()` / `optional()` helpers. Merely importing the module must not throw, so `npm run build` with placeholder env still succeeds.
- **Reuse existing types, do not redefine:** `TokenUsage`, `SystemPrompt`, `EffortLevel`, `ThinkingConfig`, `ClaudeApiError`, `classifyAnthropicError` are exported from `@/lib/anthropic` and must be reused.
- **Metering stays on for all providers:** OpenAI token counts map into `TokenUsage` with cache fields = 0.
- **`tools` is out of scope:** no consumer passes it; the openai adapter throws a `bad_request` `LlmApiError` if one is ever passed.
- **Commit after every task.** End commit messages with the repo's trailer: `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`.

---

## File Structure

**New (`lib/llm/`):**
- `types.ts` — neutral interfaces: `LlmProvider`, `LlmRequest`, `LlmMessage`, `LlmStream`, `LlmStreamEvent`, `LlmResult`, `LlmConfig`, `LlmProviderId`.
- `errors.ts` — `LlmApiError` (alias of `ClaudeApiError`) + `classifyLlmError`.
- `providers/anthropic.ts` — anthropic adapter (wraps `lib/anthropic`).
- `providers/openai-compatible.ts` — openai adapter (`openai` SDK) + its client singleton + error classifier.
- `index.ts` — `getLlmProvider()` / `resetLlmProvider()` factory + barrel re-exports.

**Modified:**
- `package.json` — add `openai` dependency.
- `lib/env.ts` — `LLM_PROVIDER`, `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL` getters.
- `.env.example` — LLM provider section.
- `lib/usage/record.ts`, `lib/usage/index.ts` — rename `meterAnthropicUsage` → `meterLlmUsage` (+ temporary alias).
- `lib/chat/prompt.ts`, `lib/chat/stream.ts` — consume `lib/llm`.
- `lib/prd/prompt.ts`, `lib/prd/generate.ts` — consume `lib/llm`.
- `lib/pipeline/prompt.ts`, `lib/pipeline/generate.ts` — consume `lib/llm`.
- `CLAUDE.md`, `README.md` — document the option.

**Unchanged:** `lib/anthropic/*` stays exactly as-is — it becomes the internals the anthropic adapter wraps. `getAnthropicClient` and the `@anthropic-ai/sdk` import stay private to that package + its adapter.

---

## Task 1: `openai` dependency + `LLM_PROVIDER` env plumbing

**Files:**
- Modify: `package.json` (dependencies)
- Modify: `lib/env.ts` (add getters)
- Modify: `.env.example`
- Test: `tests/env-llm.test.ts` (create)

**Interfaces:**
- Produces: `serverEnv.LLM_PROVIDER: "anthropic" | "openai-compatible"`, `serverEnv.OPENAI_BASE_URL: string`, `serverEnv.OPENAI_API_KEY: string`, `serverEnv.OPENAI_MODEL: string`. Each throws a specific `Error` when required-and-missing or invalid.

- [ ] **Step 1: Install the `openai` SDK**

Run: `npm install openai`
Expected: `openai` appears under `dependencies` in `package.json`; lockfile updates.

- [ ] **Step 2: Write the failing env test**

Create `tests/env-llm.test.ts`:

```ts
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
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `npx vitest run tests/env-llm.test.ts`
Expected: FAIL — `LLM_PROVIDER` / `OPENAI_*` are not properties of `serverEnv`.

- [ ] **Step 4: Add the getters to `lib/env.ts`**

Inside the `serverEnv` object (after the existing getters), add:

```ts
  /**
   * Which LLM backend to use. REQUIRED and always explicit — there is no
   * default. `anthropic` uses the Anthropic Messages API; `openai-compatible`
   * uses any OpenAI `/chat/completions` endpoint (local or cloud).
   */
  get LLM_PROVIDER(): "anthropic" | "openai-compatible" {
    const value = required("LLM_PROVIDER");
    if (value !== "anthropic" && value !== "openai-compatible") {
      throw new Error(
        `LLM_PROVIDER must be "anthropic" or "openai-compatible" (got "${value}").`,
      );
    }
    return value;
  },
  /** Base URL for the OpenAI-compatible endpoint, e.g. http://localhost:11434/v1. */
  get OPENAI_BASE_URL(): string {
    return required("OPENAI_BASE_URL");
  },
  /** API key for the OpenAI-compatible endpoint. A dummy value (e.g. "ollama") is fine for local servers. */
  get OPENAI_API_KEY(): string {
    return required("OPENAI_API_KEY");
  },
  /** Model id served by the OpenAI-compatible endpoint, e.g. "llama3.1:70b". */
  get OPENAI_MODEL(): string {
    return required("OPENAI_MODEL");
  },
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `npx vitest run tests/env-llm.test.ts`
Expected: PASS (all 5).

- [ ] **Step 6: Document the vars in `.env.example`**

Add near the top (after the `ANTHROPIC_API_KEY` block):

```bash
# --- LLM provider (REQUIRED, always explicit) ---
# "anthropic" (default product behavior) or "openai-compatible" (local/cloud).
LLM_PROVIDER="anthropic"
#
# When LLM_PROVIDER=openai-compatible, set these (and ANTHROPIC_API_KEY is unused):
#   Local example (Ollama):   http://localhost:11434/v1  +  key "ollama"
#   Cloud example (OpenAI):   https://api.openai.com/v1  +  your key
# OPENAI_BASE_URL="http://localhost:11434/v1"
# OPENAI_API_KEY="ollama"
# OPENAI_MODEL="llama3.1:70b"
```

- [ ] **Step 7: Format, verify, commit**

Run: `npx prettier --write lib/env.ts .env.example tests/env-llm.test.ts && npm run typecheck && npx vitest run tests/env-llm.test.ts`
Expected: prettier clean, typecheck passes, tests pass.

```bash
git add package.json package-lock.json lib/env.ts .env.example tests/env-llm.test.ts
git commit -m "feat(llm): add openai dep and LLM_PROVIDER env selection

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 2: Neutral types + error façade (`lib/llm/types.ts`, `lib/llm/errors.ts`)

**Files:**
- Create: `lib/llm/types.ts`
- Create: `lib/llm/errors.ts`
- Test: `tests/llm-errors.test.ts` (create)

**Interfaces:**
- Consumes: `TokenUsage`, `SystemPrompt`, `EffortLevel`, `ThinkingConfig`, `ClaudeApiError`, `classifyAnthropicError` from `@/lib/anthropic`.
- Produces:
  - `LlmProviderId = "anthropic" | "openai-compatible"`
  - `LlmConfig = { model?: string; effort?: EffortLevel; thinking?: ThinkingConfig; maxTokens?: number }`
  - `LlmRequest = { system?: SystemPrompt; messages: Anthropic.Messages.MessageParam[]; tools?: Anthropic.Messages.ToolUnion[]; config?: LlmConfig; cacheSystemPrompt?: boolean }`
  - `LlmStreamEvent = { type: "text_delta"; text: string }`
  - `LlmMessage = { id: string; model: string; stopReason: string | null; text: string; usage: TokenUsage }`
  - `LlmResult = { message: LlmMessage; usage: TokenUsage }`
  - `LlmStream extends AsyncIterable<LlmStreamEvent> { finalMessage(): Promise<LlmMessage>; abort(): void }`
  - `LlmProvider = { readonly id: LlmProviderId; createMessage(req: LlmRequest): Promise<LlmResult>; streamMessage(req: LlmRequest): LlmStream }`
  - `LlmApiError` (value + type alias of `ClaudeApiError`); `classifyLlmError(err: unknown): ClaudeApiError`; `isRetryable`.

- [ ] **Step 1: Create `lib/llm/types.ts`**

```ts
import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import type {
  EffortLevel,
  SystemPrompt,
  ThinkingConfig,
  TokenUsage,
} from "@/lib/anthropic";

export type LlmProviderId = "anthropic" | "openai-compatible";

/**
 * Provider-neutral per-request overrides. `model`/`maxTokens` are honored by
 * every adapter; `effort`/`thinking` are HINTS that non-Anthropic adapters may
 * ignore.
 */
export interface LlmConfig {
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly thinking?: ThinkingConfig;
  readonly maxTokens?: number;
}

/** A model request, independent of provider. Messages/tools reuse the SDK's shapes (text-only in this app). */
export interface LlmRequest {
  system?: SystemPrompt;
  messages: Anthropic.Messages.MessageParam[];
  tools?: Anthropic.Messages.ToolUnion[];
  config?: LlmConfig;
  /** Honored by the anthropic adapter (cache_control); ignored by openai. Default true. */
  cacheSystemPrompt?: boolean;
}

export type LlmStreamEvent = { type: "text_delta"; text: string };

export interface LlmMessage {
  readonly id: string;
  readonly model: string;
  readonly stopReason: string | null;
  /** Fully assembled response text. */
  readonly text: string;
  readonly usage: TokenUsage;
}

export interface LlmResult {
  readonly message: LlmMessage;
  readonly usage: TokenUsage;
}

export interface LlmStream extends AsyncIterable<LlmStreamEvent> {
  finalMessage(): Promise<LlmMessage>;
  abort(): void;
}

export interface LlmProvider {
  readonly id: LlmProviderId;
  createMessage(req: LlmRequest): Promise<LlmResult>;
  streamMessage(req: LlmRequest): LlmStream;
}
```

- [ ] **Step 2: Write the failing error test**

Create `tests/llm-errors.test.ts`:

```ts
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
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `npx vitest run tests/llm-errors.test.ts`
Expected: FAIL — `@/lib/llm/errors` does not exist.

- [ ] **Step 4: Create `lib/llm/errors.ts`**

```ts
import "server-only";

import { ClaudeApiError, classifyAnthropicError, isRetryable } from "@/lib/anthropic";

/**
 * The neutral error type surfaced to route handlers. It IS `ClaudeApiError`
 * (same `kind`/`retryable`/`status` fields) — every adapter classifies its own
 * SDK errors into this shape, so handlers branch on `.kind`, never on provider.
 */
export const LlmApiError = ClaudeApiError;
export type LlmApiError = ClaudeApiError;

export { isRetryable };

/**
 * Idempotent classifier for the neutral layer. An already-typed error is
 * returned unchanged; anything else is normalized (reusing the Anthropic
 * classifier, which maps unknown values to kind "unknown").
 */
export function classifyLlmError(err: unknown): ClaudeApiError {
  return classifyAnthropicError(err);
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `npx vitest run tests/llm-errors.test.ts`
Expected: PASS (both).

- [ ] **Step 6: Format, typecheck, commit**

Run: `npx prettier --write lib/llm tests/llm-errors.test.ts && npm run typecheck`
Expected: clean.

```bash
git add lib/llm/types.ts lib/llm/errors.ts tests/llm-errors.test.ts
git commit -m "feat(llm): neutral provider types + error facade

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 3: Anthropic adapter (`lib/llm/providers/anthropic.ts`)

**Files:**
- Create: `lib/llm/providers/anthropic.ts`
- Test: `tests/llm-anthropic-adapter.test.ts` (create)

**Interfaces:**
- Consumes: `LlmProvider`, `LlmRequest`, `LlmMessage`, `LlmStream`, `LlmResult` from `../types`; `streamMessage` (aliased `anthropicStream`), `createMessage` (aliased `anthropicCreate`), `extractUsage`, `classifyAnthropicError`, and types `MessageRequest`, `ClaudeModel` from `@/lib/anthropic`.
- Produces: `export const anthropicProvider: LlmProvider` (`id: "anthropic"`).

- [ ] **Step 1: Write the failing adapter test**

Create `tests/llm-anthropic-adapter.test.ts`. Mirror the SDK-mock style already used in `tests/anthropic-client.test.ts` (read it first for the exact mock shape). The adapter is thin, so mock `@/lib/anthropic`'s stream directly:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const streamMock = vi.fn();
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
    for await (const ev of stream) if (ev.type === "text_delta") texts.push(ev.text);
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/llm-anthropic-adapter.test.ts`
Expected: FAIL — adapter module missing.

- [ ] **Step 3: Create `lib/llm/providers/anthropic.ts`**

```ts
import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import {
  createMessage as anthropicCreate,
  streamMessage as anthropicStream,
  extractUsage,
  type ClaudeModel,
  type MessageRequest,
} from "@/lib/anthropic";

import type { LlmMessage, LlmProvider, LlmRequest, LlmStream } from "../types";

/** Translate a neutral request into the Anthropic client's request shape. */
function toAnthropicRequest(req: LlmRequest): MessageRequest {
  return {
    system: req.system,
    messages: req.messages,
    tools: req.tools,
    cacheSystemPrompt: req.cacheSystemPrompt,
    config: req.config
      ? {
          // Any string is a valid API model id; the SDK union is narrower.
          model: req.config.model as ClaudeModel | undefined,
          effort: req.config.effort,
          thinking: req.config.thinking,
          maxTokens: req.config.maxTokens,
        }
      : undefined,
  };
}

/** Extract concatenated text from an Anthropic message's content blocks. */
function textOf(message: Anthropic.Messages.Message): string {
  return message.content
    .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function toLlmMessage(message: Anthropic.Messages.Message): LlmMessage {
  return {
    id: message.id,
    model: message.model,
    stopReason: message.stop_reason,
    text: textOf(message),
    usage: extractUsage(message.usage),
  };
}

export const anthropicProvider: LlmProvider = {
  id: "anthropic",

  async createMessage(req) {
    const { message } = await anthropicCreate(toAnthropicRequest(req));
    const llm = toLlmMessage(message);
    return { message: llm, usage: llm.usage };
  },

  streamMessage(req): LlmStream {
    const sdkStream = anthropicStream(toAnthropicRequest(req));
    return {
      async *[Symbol.asyncIterator]() {
        for await (const event of sdkStream) {
          if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta"
          ) {
            yield { type: "text_delta", text: event.delta.text };
          }
        }
      },
      async finalMessage() {
        return toLlmMessage(await sdkStream.finalMessage());
      },
      abort() {
        sdkStream.abort();
      },
    };
  },
};
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run tests/llm-anthropic-adapter.test.ts`
Expected: PASS (all 3).

Note: `MessageRequest.config` is `Partial<ClaudeConfig>`. If typecheck rejects `model: undefined` inside the object, drop undefined keys — build the config object conditionally. Confirm with `npm run typecheck` in Step 5.

- [ ] **Step 5: Typecheck, format, commit**

Run: `npm run typecheck && npx prettier --write lib/llm/providers/anthropic.ts tests/llm-anthropic-adapter.test.ts`
Expected: clean.

```bash
git add lib/llm/providers/anthropic.ts tests/llm-anthropic-adapter.test.ts
git commit -m "feat(llm): anthropic adapter behind the neutral interface

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 4: OpenAI-compatible adapter (`lib/llm/providers/openai-compatible.ts`)

**Files:**
- Create: `lib/llm/providers/openai-compatible.ts`
- Test: `tests/llm-openai-adapter.test.ts` (create)

**Interfaces:**
- Consumes: `serverEnv` (`OPENAI_BASE_URL`/`OPENAI_API_KEY`/`OPENAI_MODEL`), `ClaudeApiError` from `@/lib/anthropic`, `STREAM_MAX_TOKENS` from `@/lib/anthropic`, neutral types from `../types`.
- Produces: `export const openAiCompatibleProvider: LlmProvider` (`id: "openai-compatible"`); `export function resetOpenAiClient(): void` (test seam).

- [ ] **Step 1: Write the failing adapter test**

Create `tests/llm-openai-adapter.test.ts`. Mock the `openai` SDK with a fake streaming client:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const createMock = vi.fn();
class FakeAPIError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
vi.mock("openai", () => {
  class OpenAI {
    chat = { completions: { create: createMock } };
    constructor(_opts: unknown) {}
  }
  // The adapter reads OpenAI.APIError for classification.
  (OpenAI as unknown as { APIError: unknown }).APIError = FakeAPIError;
  return { default: OpenAI, APIError: FakeAPIError };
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
    { id: "cc_1", model: "test-model", choices: [{ delta: { content: "Hel" }, finish_reason: null }] },
    { id: "cc_1", model: "test-model", choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] },
    { id: "cc_1", model: "test-model", choices: [{ delta: {}, finish_reason: null }], usage: { prompt_tokens: 7, completion_tokens: 2 } },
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
    for await (const ev of stream) if (ev.type === "text_delta") texts.push(ev.text);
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
    expect(body.messages[0]).toEqual({ role: "system", content: "You are a PRD author." });
    expect(body.model).toBe("test-model");
    expect(body.stream).toBe(true);
  });

  it("rejects tool use with a bad_request LlmApiError", () => {
    expect(() =>
      openAiCompatibleProvider.streamMessage({
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "x", description: "", input_schema: { type: "object" } }] as never,
      }),
    ).toThrow(/tools/i);
  });

  it("classifies a 429 as rate_limit", async () => {
    createMock.mockRejectedValue(new FakeAPIError(429, "rate limited"));
    const stream = openAiCompatibleProvider.streamMessage({ messages: [{ role: "user", content: "hi" }] });
    await expect(stream.finalMessage()).rejects.toMatchObject({ kind: "rate_limit", retryable: true });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/llm-openai-adapter.test.ts`
Expected: FAIL — adapter module missing.

- [ ] **Step 3: Create `lib/llm/providers/openai-compatible.ts`**

```ts
import "server-only";

import OpenAI from "openai";

import { ClaudeApiError, STREAM_MAX_TOKENS, type TokenUsage } from "@/lib/anthropic";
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
  const out: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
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

/** Map OpenAI usage to the canonical TokenUsage (no cache concept upstream). */
function toTokenUsage(usage: { prompt_tokens?: number; completion_tokens?: number } | undefined): TokenUsage {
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
    let text = "";
    let id = "";
    let model = req.config?.model ?? serverEnv.OPENAI_MODEL;
    let stopReason: string | null = null;
    let usage: TokenUsage = toTokenUsage(undefined);

    // Lazily start the request on first consumption so errors surface to the caller.
    const startStream = () =>
      getClient().chat.completions.create(
        { ...body, stream: true, stream_options: { include_usage: true } },
        { signal: controller.signal },
      );

    let started: ReturnType<typeof startStream> | undefined;
    const ensure = () => (started ??= startStream());

    return {
      async *[Symbol.asyncIterator]() {
        try {
          const sdkStream = await ensure();
          for await (const chunk of sdkStream) {
            if (chunk.id) id = chunk.id;
            if (chunk.model) model = chunk.model;
            if (chunk.usage) usage = toTokenUsage(chunk.usage);
            const choice = chunk.choices?.[0];
            if (choice?.finish_reason) stopReason = choice.finish_reason;
            const delta = choice?.delta?.content;
            if (delta) {
              text += delta;
              yield { type: "text_delta", text: delta };
            }
          }
        } catch (err) {
          throw classifyOpenAiError(err);
        }
      },
      async finalMessage() {
        // Drain the stream if the caller did not iterate it themselves.
        try {
          const sdkStream = await ensure();
          for await (const chunk of sdkStream) {
            if (chunk.id) id = chunk.id;
            if (chunk.model) model = chunk.model;
            if (chunk.usage) usage = toTokenUsage(chunk.usage);
            const choice = chunk.choices?.[0];
            if (choice?.finish_reason) stopReason = choice.finish_reason;
            const delta = choice?.delta?.content;
            if (delta) text += delta;
          }
        } catch (err) {
          throw classifyOpenAiError(err);
        }
        return { id, model, stopReason, text, usage };
      },
      abort() {
        controller.abort();
      },
    };
  },
};
```

> **Implementation note for the executor:** the `for await` in the consumer (`chat/stream.ts`) and then a separate `finalMessage()` both iterate the SDK stream. An async generator/stream can only be consumed once. To avoid double-draining, back the stream with a single async iterator whose results are cached: iterate once, push deltas to consumers, and remember the assembled `text`/`usage`/`id`/`model`/`stopReason` for `finalMessage()`. Implement this by memoizing the drain: have `finalMessage()` await the same underlying iteration the `for await` performs (e.g. a shared promise that resolves when the single iteration completes). Verify with the Task 4 test AND the Task 9 pipeline test (which iterates then calls `finalMessage`). If the simpler two-path version above fails those, refactor to the single-drain design before moving on.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run tests/llm-openai-adapter.test.ts`
Expected: PASS (all 4). If the "streams … then finalMessage" test fails because the stream is drained twice, apply the single-drain refactor from the note above.

- [ ] **Step 5: Typecheck, format, commit**

Run: `npm run typecheck && npx prettier --write lib/llm/providers/openai-compatible.ts tests/llm-openai-adapter.test.ts`
Expected: clean.

```bash
git add lib/llm/providers/openai-compatible.ts tests/llm-openai-adapter.test.ts
git commit -m "feat(llm): openai-compatible adapter (streaming, usage, errors)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 5: Provider factory + barrel (`lib/llm/index.ts`)

**Files:**
- Create: `lib/llm/index.ts`
- Test: `tests/llm-factory.test.ts` (create)

**Interfaces:**
- Consumes: `serverEnv.LLM_PROVIDER`, `anthropicProvider`, `openAiCompatibleProvider`.
- Produces: `getLlmProvider(): LlmProvider`, `resetLlmProvider(): void`, and re-exports of all neutral types + `LlmApiError` + `classifyLlmError` + `isRetryable`.

- [ ] **Step 1: Write the failing factory test**

Create `tests/llm-factory.test.ts`:

```ts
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/llm-factory.test.ts`
Expected: FAIL — `@/lib/llm` barrel missing `getLlmProvider`.

- [ ] **Step 3: Create `lib/llm/index.ts`**

```ts
import "server-only";

import { serverEnv } from "@/lib/env";

import { anthropicProvider } from "./providers/anthropic";
import { openAiCompatibleProvider } from "./providers/openai-compatible";
import type { LlmProvider } from "./types";

let cached: LlmProvider | undefined;

/** The configured provider, chosen by `LLM_PROVIDER` and built once. */
export function getLlmProvider(): LlmProvider {
  if (!cached) {
    cached =
      serverEnv.LLM_PROVIDER === "anthropic"
        ? anthropicProvider
        : openAiCompatibleProvider;
  }
  return cached;
}

/** Test-only reset so a changed `LLM_PROVIDER` takes effect. */
export function resetLlmProvider(): void {
  cached = undefined;
}

export type {
  LlmConfig,
  LlmMessage,
  LlmProvider,
  LlmProviderId,
  LlmRequest,
  LlmResult,
  LlmStream,
  LlmStreamEvent,
} from "./types";

export { LlmApiError, classifyLlmError, isRetryable } from "./errors";
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run tests/llm-factory.test.ts`
Expected: PASS (all 3).

- [ ] **Step 5: Typecheck, format, commit**

Run: `npm run typecheck && npx prettier --write lib/llm/index.ts tests/llm-factory.test.ts`

```bash
git add lib/llm/index.ts tests/llm-factory.test.ts
git commit -m "feat(llm): provider factory + barrel exports

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 6: Rename metering seam to `meterLlmUsage` (with temporary alias)

**Files:**
- Modify: `lib/usage/record.ts`
- Modify: `lib/usage/index.ts`
- Test: `tests/usage-metering.test.ts` (extend)

**Interfaces:**
- Produces: `meterLlmUsage(user: ActingUser, source: LlmUsageSource, options: MeterOptions): Promise<UsageModel>`; type `LlmUsageSource` (= existing `AnthropicUsageSource` plus `LlmMessage`). Keep `meterAnthropicUsage` as a re-export alias of `meterLlmUsage` so existing call sites still compile until Tasks 7–9 migrate them.

- [ ] **Step 1: Write the failing test**

Add to `tests/usage-metering.test.ts` (read the file first for its existing mock/setup; reuse them):

```ts
it("meterLlmUsage records usage from a neutral LlmMessage", async () => {
  // Arrange a fake acting user + an LlmMessage-shaped source; reuse this file's
  // existing prisma mock / spy for `usage.create`.
  const message = {
    id: "msg_9",
    model: "test-model",
    stopReason: "stop",
    text: "hi",
    usage: {
      inputTokens: 5,
      outputTokens: 3,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      thinkingTokens: null,
      totalInputTokens: 5,
      totalTokens: 8,
    },
  };
  const { meterLlmUsage } = await import("@/lib/usage");
  const rec = await meterLlmUsage({ id: "u1" }, message.usage, {
    model: message.model,
    kind: "chat",
    requestId: message.id,
  });
  expect(rec.totalTokens).toBe(8);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `RUN_DB_TESTS=docker npx vitest run tests/usage-metering.test.ts` (or the file's existing run mode)
Expected: FAIL — `meterLlmUsage` is not exported.

- [ ] **Step 3: Rename in `lib/usage/record.ts`**

Rename the function `meterAnthropicUsage` → `meterLlmUsage`. Rename the type `AnthropicUsageSource` → `LlmUsageSource` and widen it to also accept a neutral message:

```ts
export type LlmUsageSource =
  | TokenUsage
  | Anthropic.Messages.Usage
  | { readonly usage: Anthropic.Messages.Usage }
  | { readonly usage: TokenUsage };
```

`normalizeUsage` already handles `{ usage }` and `TokenUsage`; confirm the `hasUsageProp` branch returns the `TokenUsage` unchanged (it flows through `extractUsage`/`isTokenUsage`). Add at the bottom of the file a back-compat alias:

```ts
/** @deprecated use meterLlmUsage. Kept until all call sites migrate. */
export const meterAnthropicUsage = meterLlmUsage;
```

- [ ] **Step 4: Update `lib/usage/index.ts` exports**

Export both names and the renamed type:

```ts
export {
  recordUsage,
  meterLlmUsage,
  meterAnthropicUsage, // deprecated alias
  normalizeUsage,
  type RecordUsageInput,
  type MeterOptions,
  type ActingUser,
  type LlmUsageSource,
} from "./record";
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `RUN_DB_TESTS=docker npx vitest run tests/usage-metering.test.ts`
Expected: PASS. Existing `meterAnthropicUsage` tests still pass via the alias.

- [ ] **Step 6: Typecheck, format, commit**

Run: `npm run typecheck && npx prettier --write lib/usage/record.ts lib/usage/index.ts tests/usage-metering.test.ts`

```bash
git add lib/usage/record.ts lib/usage/index.ts tests/usage-metering.test.ts
git commit -m "refactor(usage): rename meterAnthropicUsage -> meterLlmUsage (alias kept)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 7: Migrate chat to `lib/llm`

**Files:**
- Modify: `lib/chat/prompt.ts` (import + return type)
- Modify: `lib/chat/stream.ts` (provider, events, final message, metering, errors)
- Test: `tests/chat-api.test.ts`, `tests/chat-prompt.test.ts` (adjust if they assert SDK-shaped types)

**Interfaces:**
- Consumes: `getLlmProvider`, `classifyLlmError`, `LlmRequest` from `@/lib/llm`; `meterLlmUsage` from `@/lib/usage`.

- [ ] **Step 1: Update `lib/chat/prompt.ts`**

Change the import and return type only (fields are identical):

```ts
import type { LlmRequest } from "@/lib/llm";
// ...
export function buildChatRequest(history: readonly ChatTurn[]): LlmRequest {
```

- [ ] **Step 2: Update `lib/chat/stream.ts`**

Replace the Anthropic imports:

```ts
import { classifyLlmError, getLlmProvider } from "@/lib/llm";
import { meterLlmUsage } from "@/lib/usage";
```

Replace the stream typing + start:

```ts
let stream: ReturnType<ReturnType<typeof getLlmProvider>["streamMessage"]> | undefined;
// ...
stream = getLlmProvider().streamMessage(buildChatRequest(history));
```

Simplify the event loop:

```ts
for await (const event of stream) {
  if (event.type === "text_delta") {
    partial += event.text;
    send("delta", { text: event.text });
  }
}
```

Use the neutral message (drop the old `textOf`):

```ts
const message = await stream.finalMessage();
const content = message.text || partial;

const turn = await completeAssistantTurn(projectId, content);
const metered = await meterLlmUsage(user, message.usage, {
  model: message.model,
  kind: CHAT_USAGE_KIND,
  requestId: message.id,
});

send("done", {
  turnId: turn.id,
  messageId: message.id,
  stopReason: message.stopReason,
  usage: { totalTokens: metered.totalTokens },
});
```

Replace the catch classifier: `const failure = classifyLlmError(err);` (fields `kind`/`message`/`retryable`/`status` are unchanged). Remove any now-unused `textOf` helper/import in this file.

- [ ] **Step 3: Run the chat tests**

Run: `npx vitest run tests/chat-api.test.ts tests/chat-prompt.test.ts`
Expected: PASS. If a test mocked `@/lib/anthropic`'s `streamMessage`, repoint it to mock `@/lib/llm`'s `getLlmProvider().streamMessage` (return the neutral fake stream from Task 3's test, which yields `{type:"text_delta"}` and a neutral `finalMessage`).

- [ ] **Step 4: Typecheck, format, commit**

Run: `npm run typecheck && npx prettier --write lib/chat/prompt.ts lib/chat/stream.ts tests/chat-api.test.ts tests/chat-prompt.test.ts`

```bash
git add lib/chat/prompt.ts lib/chat/stream.ts tests/chat-api.test.ts tests/chat-prompt.test.ts
git commit -m "refactor(chat): consume provider-neutral lib/llm

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 8: Migrate PRD generation to `lib/llm`

**Files:**
- Modify: `lib/prd/prompt.ts` (import + return types)
- Modify: `lib/prd/generate.ts` (provider, events, final message, metering, errors)
- Test: `tests/prd-api.test.ts` (adjust mocks if needed)

**Interfaces:**
- Consumes: same as Task 7.

- [ ] **Step 1: Update `lib/prd/prompt.ts`**

Replace `import type { MessageRequest } from "@/lib/anthropic";` with `import type { LlmRequest } from "@/lib/llm";` and change every `MessageRequest` return type to `LlmRequest` (two builder functions — see `lib/prd/prompt.ts:101` and `:138`).

- [ ] **Step 2: Update `lib/prd/generate.ts`**

Apply the same four edits as chat (Task 7 Step 2), adapted to this file:
- Imports: `import { classifyLlmError, getLlmProvider, type LlmRequest } from "@/lib/llm";` and `import { meterLlmUsage } from "@/lib/usage";` (replace the multi-line `@/lib/anthropic` import at `lib/prd/generate.ts:7` and the `MessageRequest` type usage at `:70`).
- `stream` typing + `stream = getLlmProvider().streamMessage(request);`
- Event loop → `if (event.type === "text_delta") { partial += event.text; send("delta", { text: event.text }); }`
- `const message = await stream.finalMessage(); const content = message.text || partial;`
- `meterLlmUsage(user, message.usage, { model: message.model, kind: usageKind, requestId: message.id })`
- `send("done", { messageId: message.id, stopReason: message.stopReason, ... })`
- catch: `classifyLlmError(err)`
- Remove the file's now-unused `textOf` helper/import.

- [ ] **Step 3: Run the PRD tests**

Run: `npx vitest run tests/prd-api.test.ts`
Expected: PASS. Repoint any `@/lib/anthropic` stream mock to `@/lib/llm` as in Task 7 Step 3.

- [ ] **Step 4: Typecheck, format, commit**

Run: `npm run typecheck && npx prettier --write lib/prd/prompt.ts lib/prd/generate.ts tests/prd-api.test.ts`

```bash
git add lib/prd/prompt.ts lib/prd/generate.ts tests/prd-api.test.ts
git commit -m "refactor(prd): consume provider-neutral lib/llm

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 9: Migrate pipeline (decompose) to `lib/llm`

**Files:**
- Modify: `lib/pipeline/prompt.ts` (import + return type)
- Modify: `lib/pipeline/generate.ts` (provider, events, final message, metering, errors)
- Test: `tests/pipeline-api.test.ts` (adjust mocks if needed)

**Interfaces:**
- Consumes: same as Task 7.

- [ ] **Step 1: Update `lib/pipeline/prompt.ts`**

Replace `import type { MessageRequest } from "@/lib/anthropic";` with `import type { LlmRequest } from "@/lib/llm";`; change `buildDecompositionRequest`'s return type (`lib/pipeline/prompt.ts:63`) to `LlmRequest`.

- [ ] **Step 2: Update `lib/pipeline/generate.ts`**

Apply the same edits as Task 8 Step 2, adapted:
- Imports: replace `import { classifyAnthropicError, streamMessage } from "@/lib/anthropic";` (at `lib/pipeline/generate.ts:5`) and `import { meterAnthropicUsage } from "@/lib/usage";` (at `:9`) with `import { classifyLlmError, getLlmProvider } from "@/lib/llm";` and `import { meterLlmUsage } from "@/lib/usage";`.
- `stream = getLlmProvider().streamMessage(request);`
- Event loop → `text_delta`.
- `const message = await stream.finalMessage(); const content = message.text || partial;`
- `meterLlmUsage(user, message.usage, { model: message.model, kind: DECOMPOSE_GENERATE_KIND, requestId: message.id })`
- `send("done", { stopReason: message.stopReason, ... })` where present.
- catch: `classifyLlmError(err)`.
- Remove the now-unused `textOf` helper/import.

**This is the key regression check for the openai adapter's single-drain behavior:** this streamer iterates the stream in a `for await` AND then calls `stream.finalMessage()`. Confirm `content` equals the full assembled text under BOTH adapters.

- [ ] **Step 3: Run the pipeline tests**

Run: `npx vitest run tests/pipeline-api.test.ts tests/pipeline-parse.test.ts`
Expected: PASS. Repoint stream mocks to `@/lib/llm` as before.

- [ ] **Step 4: Typecheck, format, commit**

Run: `npm run typecheck && npx prettier --write lib/pipeline/prompt.ts lib/pipeline/generate.ts tests/pipeline-api.test.ts`

```bash
git add lib/pipeline/prompt.ts lib/pipeline/generate.ts tests/pipeline-api.test.ts
git commit -m "refactor(pipeline): consume provider-neutral lib/llm

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 10: Remove aliases, sweep imports, update docs, full CI gate

**Files:**
- Modify: `lib/usage/record.ts`, `lib/usage/index.ts` (drop the `meterAnthropicUsage` alias)
- Modify: `CLAUDE.md`, `README.md`
- Test: none new — this task is verification + docs

**Interfaces:**
- Consumes: nothing new. Produces: a clean `@/lib/anthropic`-is-adapter-only boundary.

- [ ] **Step 1: Confirm no non-adapter consumer still imports the client surface**

Run: `grep -rn "meterAnthropicUsage\|classifyAnthropicError\|from \"@/lib/anthropic\"" lib app --include=*.ts | grep -v "lib/anthropic/" | grep -v "lib/llm/providers/anthropic.ts"`
Expected: **no output.** Any hit is a consumer that still needs migrating (fix it before proceeding). Doc-comment mentions of `meterAnthropicUsage` in `lib/limits.ts` / `lib/usage/*` comments are fine to update to `meterLlmUsage` but are not blockers.

- [ ] **Step 2: Remove the deprecated alias**

Delete `export const meterAnthropicUsage = meterLlmUsage;` from `lib/usage/record.ts` and the `meterAnthropicUsage` line from `lib/usage/index.ts`.

- [ ] **Step 3: Typecheck to prove the alias is unused**

Run: `npm run typecheck`
Expected: PASS. A failure means a call site was missed in Tasks 7–9 — migrate it, then re-run.

- [ ] **Step 4: Update `CLAUDE.md`**

- In the "Architecture & conventions" domains list, change the `anthropic` entry to note it is now one adapter behind `lib/llm`: e.g. `llm` (provider-neutral façade + factory) and `anthropic` / openai-compatible adapters — the ONLY places an SDK/key lives, server-only.
- In "Environment", note `npm run build` now also needs an `LLM_PROVIDER` placeholder, and that `openai-compatible` needs `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL`.
- Add one line: "Pluggable model backend: `LLM_PROVIDER` selects `anthropic` or `openai-compatible` (any OpenAI `/chat/completions` endpoint, local or cloud). Non-Anthropic backends do not support prompt caching / thinking / effort — those config fields are ignored."

- [ ] **Step 5: Update `README.md`**

In the Features and Tech-stack sections, add that the backend is pluggable to any OpenAI-compatible endpoint (local Ollama/LM Studio/vLLM or cloud) via `LLM_PROVIDER`, with the caching/thinking/effort caveat.

- [ ] **Step 6: Verify PRD/decompose parsing tolerates imperfect model output (no crash)**

Run: `npx vitest run tests/prd-sections.test.ts tests/pipeline-parse.test.ts`
Expected: PASS. These already cover malformed/partial output. If any assumes Claude-perfect formatting and would crash, note it — do NOT harden here (out of scope per spec); just confirm current behavior is non-crashing.

- [ ] **Step 7: Run the full CI gate locally**

Run each and confirm green:
```bash
npm run lint
npm run format:check
npm run typecheck
npm run build            # needs AUTH_SECRET + DATABASE_URL + ANTHROPIC_API_KEY + LLM_PROVIDER placeholders
RUN_DB_TESTS=docker npm test   # DB-gated + integration suites (needs Docker)
```
Expected: all pass. `build` is session-aware and needs the placeholders above in env.

- [ ] **Step 8: Commit**

```bash
git add lib/usage/record.ts lib/usage/index.ts CLAUDE.md README.md
git commit -m "chore(llm): drop metering alias, document pluggable backend

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Self-Review (author checklist — completed)

**Spec coverage:**
- Neutral façade `lib/llm/` → Tasks 2, 5. ✅
- Anthropic adapter (unchanged behavior) → Task 3. ✅
- OpenAI-compatible adapter (system→message, tools reject, effort/thinking/cache ignored, usage map cache=0, abort, error classify) → Task 4. ✅
- `LLM_PROVIDER` required + `OPENAI_*` env → Task 1. ✅
- Config generalization (`model: string` widening) → handled in Task 2 (`LlmConfig`) + Task 3 cast. ✅
- Consumer refactor (3 streamers + prompt builders) → Tasks 7, 8, 9. ✅
- Metering stays on, mapped token counts → Task 4 (`toTokenUsage`) + Task 6 (`meterLlmUsage`). ✅
- `openai` dependency → Task 1. ✅
- Tests (adapter mapping, stream/usage, factory, env, metering) → Tasks 1–6. ✅
- Docs + `.env.example` + migration note → Task 1 (env), Task 10 (CLAUDE.md/README). ✅
- Weak-model non-crash verification → Task 10 Step 6. ✅
- CI gates → Task 10 Step 7. ✅

**Placeholder scan:** No TBD/TODO; every code step has real content. ✅

**Type consistency:** `LlmRequest`/`LlmMessage`/`LlmStream`/`LlmProvider` names and fields are identical across Tasks 2–9. `meterLlmUsage(user, message.usage, {model, kind, requestId})` signature consistent across Tasks 6–9. `text_delta` event shape consistent across adapters and consumers. ✅

**Known risk carried into execution:** the openai adapter's single-drain-vs-double-iteration concern (Task 4 note) is the one place the naive implementation can go wrong; Task 9's pipeline test is the guard. ✅
