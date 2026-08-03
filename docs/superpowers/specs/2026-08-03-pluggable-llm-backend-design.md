# Pluggable LLM backend — design spec

**Date:** 2026-08-03
**Status:** Approved for planning
**Topic:** Let operators run Forge Web against a non-Claude, OpenAI-compatible model (local or cloud) instead of the Anthropic Messages API.

## Goal

Introduce a provider-neutral LLM boundary so the app can talk to either:

1. **`anthropic`** — the current Anthropic Messages API (prompt caching, adaptive thinking, effort). Behaviour unchanged.
2. **`openai-compatible`** — any endpoint speaking the OpenAI `/chat/completions` schema, selected by base URL + key + model. Covers local runners (Ollama, LM Studio, vLLM, llama.cpp) and cloud (OpenAI, Together, Groq, OpenRouter, LiteLLM).

The active backend is chosen **once per deployment** via env. There is no per-user or per-project model selection, and no UI change.

## Decisions (locked)

- **Backend type:** OpenAI-compatible adapter only (not a native multi-SDK abstraction).
- **Selection:** deploy-time env, exactly one active provider.
- **Provider is always explicit:** `LLM_PROVIDER` is **required** — even for Anthropic. This is a deliberate breaking change to existing deployments and the build/CI env.
- **Metering stays on for all providers:** OpenAI-compatible token counts are mapped into the existing `TokenUsage` shape (cache fields = 0), so per-user metering and limits keep working identically.

## Non-goals / accepted tradeoffs

- **No prompt caching, thinking, or effort** on `openai-compatible`. Those config fields are accepted but ignored by that adapter → higher cost/latency and quality that depends entirely on the chosen model.
- **PRD/decompose quality on weak local models is not guaranteed.** We only guarantee the app does not *crash* on imperfect model output — section parsing (`lib/prd/sections`) already tolerates malformed sections; we verify that, we do not harden it further here.
- **Tools are out of scope.** No consumer passes `tools` today; the OpenAI adapter throws a clear "tools not supported" error if one ever is.
- No streaming-of-thinking, no multi-provider fan-out, no cost estimation in currency.

## Current architecture (what we are changing)

`lib/anthropic/` is today the single `server-only` boundary. The rest of the app consumes a small surface — but that surface **leaks the Anthropic SDK's event and message shapes** into three streaming consumers and metering:

- `streamMessage(req)` returns the SDK `MessageStream`; consumers do `for await (const event of stream)` and branch on `event.type === "content_block_delta" && event.delta.type === "text_delta"`.
- `stream.finalMessage()` returns an `Anthropic.Messages.Message`; consumers read `.model`, `.id`, `.stop_reason`, `.usage`, and derive text via `textOf(message)`.
- `stream.abort()` is called on client disconnect.
- `meterAnthropicUsage(user, message, …)` consumes the raw Anthropic message.

Consumers of note (all `server-only`):

- `lib/chat/stream.ts`, `lib/prd/generate.ts`, `lib/pipeline/generate.ts` — the three streamers.
- `lib/chat/prompt.ts`, `lib/prd/prompt.ts`, `lib/pipeline/prompt.ts` — build `MessageRequest` (type only; no SDK calls). No consumer passes `tools`.
- `lib/usage/record.ts` — `meterAnthropicUsage` / `normalizeUsage`. `TokenUsage` is already provider-neutral.

So the work is not "add a second client" — it is **introducing a neutral boundary** and moving the Anthropic client behind it as one adapter.

## Target architecture

### New neutral façade: `lib/llm/`

`lib/llm/` becomes the only module the rest of the app imports for model calls. `lib/anthropic/` is retained but demoted to *one adapter behind the façade* — preserving the invariant "the SDK/key lives in exactly one place per provider."

**`lib/llm/types.ts`**

```ts
// Request: same fields as today's MessageRequest, provider-neutral.
export interface LlmRequest {
  system?: SystemPrompt;                       // string | text blocks
  messages: Anthropic.Messages.MessageParam[]; // text-only in this app; both adapters map it
  tools?: Anthropic.Messages.ToolUnion[];      // unused today; openai adapter rejects
  config?: Partial<LlmConfig>;                 // model/effort/thinking/maxTokens hints
  cacheSystemPrompt?: boolean;                 // honored by anthropic, ignored by openai
}

export type LlmStreamEvent = { type: "text_delta"; text: string };

export interface LlmMessage {
  id: string;
  model: string;
  stopReason: string | null;
  text: string;            // fully assembled text
  usage: TokenUsage;       // reused from lib/anthropic/usage
}

export interface LlmResult {
  message: LlmMessage;
  usage: TokenUsage;
}

export interface LlmStream extends AsyncIterable<LlmStreamEvent> {
  finalMessage(): Promise<LlmMessage>;
  abort(): void;
}

export interface LlmProvider {
  readonly id: "anthropic" | "openai-compatible";
  createMessage(req: LlmRequest): Promise<LlmResult>;
  streamMessage(req: LlmRequest): LlmStream;
}
```

`SystemPrompt` and `TokenUsage` are re-exported from their existing homes; `MessageRequest` becomes a deprecated alias of `LlmRequest` during migration, then removed once consumers are updated.

**`lib/llm/index.ts`** — `getLlmProvider(): LlmProvider` returns a lazily-built singleton chosen by `LLM_PROVIDER`. Also exports `resetLlmProvider()` for tests (mirrors `resetAnthropicClient`). Re-exports the neutral types, `classifyLlmError`, and `LlmApiError`.

### Config generalization (`lib/anthropic/config.ts` → shared)

- Rename/re-home `ClaudeConfig` → `LlmConfig`. `model` widens from `Anthropic.Messages.Model` to `string` (OpenAI model ids are not in the SDK union). `effort` and `thinking` stay but are documented as **hints** that non-Anthropic adapters may ignore.
- `DEFAULT_MODEL` becomes provider-aware: for `openai-compatible` the default model is `OPENAI_MODEL`. `resolveConfig` still merges partial overrides.
- `STREAM_MAX_TOKENS` unchanged and applies to both adapters (as `max_tokens` / `max_completion_tokens`).

### Anthropic adapter: `lib/llm/providers/anthropic.ts`

Wraps the existing `lib/anthropic` client with **no behaviour change**:

- Reuses `buildBody` (model/effort/thinking/`output_config`/cache).
- `streamMessage` maps SDK stream → `LlmStream`: yields `{type:"text_delta", text}` for `content_block_delta` text deltas; `finalMessage()` builds `LlmMessage` from the SDK message (`id`, `model`, `stop_reason`, assembled text, `extractUsage`); `abort()` delegates to the SDK stream.
- `createMessage` maps `createMessage` result → `LlmResult`.
- Errors via existing `classifyAnthropicError`.

`getAnthropicClient` / the SDK import stay private to this adapter.

### OpenAI-compatible adapter: `lib/llm/providers/openai-compatible.ts`

Uses the `openai` SDK constructed with `{ baseURL: OPENAI_BASE_URL, apiKey: OPENAI_API_KEY }` (lazy singleton).

Request mapping:

- **System prompt** → a leading `{role:"system", content}` message (flatten text blocks to a string). `cacheSystemPrompt` ignored.
- **Messages** → OpenAI chat messages. This app's content is text-only; map `role` + text. If a non-text content block is encountered, throw a clear error (defensive — not expected).
- **`tools`** present → throw `LlmApiError` kind `bad_request`, "tools not supported by openai-compatible provider".
- **config** → `model` (from `config.model` or `OPENAI_MODEL`), `max_tokens`/`max_completion_tokens` from `maxTokens`. `effort`/`thinking` ignored.

Streaming:

- `stream: true` with `stream_options: { include_usage: true }`.
- Iterate chunks, emit `text_delta` from `choices[0].delta.content`; accumulate for `finalMessage().text`.
- `finalMessage()`: `id` and `model` from chunks, `stopReason` from `choices[0].finish_reason`, usage from the final usage chunk mapped to `TokenUsage` (`prompt_tokens`→`inputTokens`, `completion_tokens`→`outputTokens`, cache fields `0`, `thinkingTokens: null`, totals derived).
- `abort()` via an `AbortController` passed to the request.

Errors: `classifyLlmError` maps `openai` SDK errors (`APIError`/status codes/connection/timeout) into the **existing** `ClaudeErrorKind` set so route handlers and metering are unchanged. `ClaudeApiError` is generalized/aliased as `LlmApiError` (same fields).

### Environment (`lib/env.ts`, lazy getters)

New required/conditional vars, validated on first access (import stays side-effect free, so `npm run build` with placeholders still works):

| Var | Required when | Notes |
|-----|---------------|-------|
| `LLM_PROVIDER` | always | `"anthropic"` \| `"openai-compatible"`. Unknown value → specific error. |
| `ANTHROPIC_API_KEY` | provider = anthropic | as today |
| `OPENAI_BASE_URL` | provider = openai-compatible | e.g. `http://localhost:11434/v1` |
| `OPENAI_API_KEY` | provider = openai-compatible | dummy allowed for local (e.g. `ollama`) |
| `OPENAI_MODEL` | provider = openai-compatible | model id, e.g. `llama3.1:70b` |

`.env.example` gains a commented `--- LLM provider ---` section documenting both modes.

### Consumer refactor

The three streamers switch `@/lib/anthropic` → `@/lib/llm`:

- `stream = getLlmProvider().streamMessage(req)`.
- Event branch simplifies to `if (event.type === "text_delta")`.
- `const message = await stream.finalMessage()` → use `message.text` directly (drop `textOf`).
- `classifyAnthropicError` → `classifyLlmError`.
- `meterAnthropicUsage(user, message, {...})` → `meterLlmUsage(user, message, {...})`, reading `message.model` / `message.id` / `message.usage`.

Prompt builders: return type `MessageRequest` → `LlmRequest` (pure rename; fields identical).

`lib/usage/record.ts`: rename `meterAnthropicUsage` → `meterLlmUsage`, accepting an `LlmMessage` (or `{usage, model, id}`); internals (`recordUsage`, `normalizeUsage`) unchanged since `TokenUsage` is already neutral. Keep a thin deprecated `meterAnthropicUsage` alias only if it reduces churn, else update all call sites.

## Dependencies

- Add `openai` (latest v4/v5) to `dependencies`.
- Keep `@anthropic-ai/sdk`.

## Testing

New:

- **OpenAI adapter — request mapping:** system→leading message, text message mapping, `tools`→error, effort/thinking/cache ignored. Uses a mocked `openai` SDK stub mirroring the existing Anthropic-SDK mock style in `tests/anthropic-*.test.ts`.
- **OpenAI adapter — stream + usage:** deltas emit `text_delta`, `finalMessage()` assembles text + maps usage; `abort()` aborts.
- **Factory + env:** `LLM_PROVIDER` selection; missing `OPENAI_BASE_URL`/`OPENAI_MODEL` → specific validation errors; unknown provider → error.
- **Metering:** OpenAI usage shape → `TokenUsage` mapping (cache = 0), attributed to the user.

Regression:

- Anthropic adapter emits the same normalized events/message as before (guards the refactor).
- Existing Anthropic tests stay green — import-path and `meterLlmUsage` rename updates only.
- `format:check`, `lint`, `typecheck`, `build`, and DB-gated suites (`RUN_DB_TESTS=1`) all pass — these are the CI gates.

## Docs / rollout

- Update `.env.example` and `CLAUDE.md` (the "`npm run build` needs … placeholders" note now includes `LLM_PROVIDER`; add a short "Pluggable model backend" line to Architecture).
- `README.md` Tech-stack/Features: note the OpenAI-compatible option.
- **Migration note for operators:** existing deployments must add `LLM_PROVIDER=anthropic` or sign-in/first model call fails fast with a clear env error.

## Risk summary

- **Breaking env change** (`LLM_PROVIDER` required) — mitigated by a fail-fast, specific error message and docs.
- **Feature loss on openai-compatible** (no cache/thinking/effort) — documented as an accepted tradeoff, not a bug.
- **Weak-model output** — bounded by verifying section parsing does not crash; quality is the operator's model choice.
