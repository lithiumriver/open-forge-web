# Forge Web — Claude Code Configuration

## What this is

**Forge Web** is a hosted, multi-user **Next.js (App Router) + TypeScript** web app that reproduces the PRD-authoring part of Agent Forge as a team chat product: chat an idea → generate a 21-section PRD → (optionally) decompose it into a product vision + feature docs → export. **Pure Messages API** (`claude-opus-4-8`), pluggable SSO (Google / Microsoft Entra ID / GitHub / generic OIDC), Postgres, per-user usage metering + limits, human approval checkpoints on every generated artifact.

It **does not build software** — it authors PRDs and decompositions only (no agent-team generation, no build/GitHub integration).

**Source of truth:** `docs/product-vision.md`. `docs/PRD.md` is the preserved historical original (banner at top).

## Commands

```bash
npm run dev            # local dev server (needs .env — see below)
npm run lint           # ESLint
npm run format:check   # Prettier --check  ⚠️ a CI gate — see below
npm run typecheck      # tsc --noEmit
npm run build          # next build (needs AUTH_SECRET + DATABASE_URL + ANTHROPIC_API_KEY placeholders in env)
npm test               # Vitest — DEFAULT run skips DB/integration/bundle suites
npm run test:watch     # Vitest watch mode

# Prisma (client outputs to lib/generated/prisma — see Gotchas)
npm run db:generate    # prisma generate (also runs postinstall)
npm run db:migrate     # prisma migrate dev (local schema changes)
npm run db:validate    # prisma validate
```

**Single test:** `npx vitest run tests/<file>.test.ts`, or by name `npx vitest run -t "<pattern>"`. Test suites split by suffix: `*.test.ts` run by default; `*.integration.test.ts` (and the bundle suite) are DB-gated and skipped unless `RUN_DB_TESTS=1`/`RUN_DB_TESTS=docker` (see CI gates). Many domains have paired `*-acceptance.test.ts` (pure) and `*-acceptance.integration.test.ts` (live-DB) suites.

## CI gates — all four must pass (this is the #1 gotcha)

CI runs **`lint` + `format:check` + `typecheck` + `build`**, plus tests with `RUN_DB_TESTS=1`. A passing `npm test` is **not** sufficient:

- **`format:check`** is a gate. Prettier drift silently breaks CI even when everything else is green. Run it before committing; `npm run format:check` (or `npx prettier --write <files>`).
- **DB-gated tests:** `npm test` **skips** the live-DB, `*.integration.test.ts`, and bundle suites. CI runs them against a Postgres service via `RUN_DB_TESTS=1`. To run them locally: `RUN_DB_TESTS=docker npm test` (spins an ephemeral `postgres:17`, needs Docker). Always verify DB suites before claiming CI-green.

## Environment

Server-only env via `lib/env.ts` (lazy getters — validated on first access, not import). Copy `.env.example` → `.env` (gitignored). Required: `ANTHROPIC_API_KEY`, `DATABASE_URL`, `AUTH_SECRET`, `LLM_PROVIDER`. **SSO is selectable** — set at least one provider's vars (`AUTH_GOOGLE_*`, `AUTH_MICROSOFT_ENTRA_ID_*`, `AUTH_GITHUB_*`, or `AUTH_OIDC_*`); `lib/auth-providers.ts` enables each provider only when its vars are present, so all are optional. `AUTH_ALLOWED_EMAIL_DOMAINS` is **fail-closed in production** (unset in prod → all sign-ins refused; see `evaluateSignIn`). `npm run build` needs `AUTH_SECRET` (+ DB + Anthropic + `LLM_PROVIDER`) placeholders because the root layout is session-aware; provider vars are not needed at build. When `LLM_PROVIDER=openai-compatible`, also set `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL`.

**Pluggable model backend:** `LLM_PROVIDER` selects `anthropic` or `openai-compatible` (any OpenAI `/chat/completions` endpoint, local or cloud). Non-Anthropic backends do not support prompt caching / thinking / effort — those config fields are ignored.

## Architecture & conventions

- **`lib/<domain>/` pairs with `app/api/...` routes.** Domains: `llm` (provider-neutral façade + factory, with `anthropic` and `openai-compatible` adapters under `lib/llm/providers/` — the ONLY places an SDK/key lives, server-only), `forge` (verbatim skill-prompt loaders), `prd`, `pipeline` (decompose), `projects` (artifacts, audit, state-machine, resume, export, ownership), `usage` + `limits`, `auth`.
- **Streaming:** SSE Route Handlers (`runtime="nodejs"`, `force-dynamic`); reuse the `create-streaming-route` and `implement-approval-checkpoint` skill patterns. Never call an LLM provider or touch secrets from client components.
- **Project lifecycle:** `draft → prd_ready → (decomposed)`. Terminal deliverable = approved PRD or approved decomposition. Approvals are transactional and write an `artifact_approved` audit row.
- Strict TypeScript; SDK/Prisma types reused, not redefined. Approval gates are version-strict (editing an approved artifact re-locks).

## Gotchas (hard-won)

- **Reserved/unused enum scaffolding:** the removed states (`agent` ArtifactKind; `agents_ready`/`building`/`build_paused`/`pr_open`/`complete` ProjectStatus; `build_action_*` AuditAction) are intentionally kept in the Prisma enums **and** the TS mirror consts (`ARTIFACT_KINDS`, `PROJECT_STATUSES`, `AUDIT_ACTIONS`) guarded by `_AssertLocalIsPrisma`/`_AssertPrismaIsLocal` in `lib/projects/{artifacts,audit,repository}.ts`. **Do not remove them — typecheck breaks.** (No enum-drop migration was done.)
- **Prisma 7:** `prisma-client` generator outputs to `lib/generated/prisma`. Incompatible with `@auth/prisma-adapter`, so **NextAuth v5 uses JWT sessions** + a `signIn` upsert into `users`.
- **Next.js 16:** `middleware.ts` works but is deprecated → `proxy.ts` (tech debt, emits a build warning).
- **Live e2e:** `tests/e2e-live.integration.test.ts` drives the real model + Docker Postgres; gated `RUN_LIVE_E2E=1` (spends tokens), skipped by default/CI.

## Agent Forge

Custom agent team under `.claude/plugins/agent-forge/agents/` (coordinated by `project-orchestrator`) built this app; the Forge skills (`forge-build-prd`, `forge-decompose-prd`) are also what the app vendors into `lib/forge` as system prompts. The app is built — new work is normal incremental development, not a fresh Forge run.

> ⚠️ **Working with the orchestrator:** `project-orchestrator` spawns nested child subagents that keep working after the parent reports "completed." Don't hand-edit the tree while orchestration is in flight, and verify subagent "green" reports against `git status`/`git log` yourself.

# context-mode — MANDATORY routing rules

You have context-mode MCP tools available. These rules are NOT optional — they protect your context window from flooding. A single unrouted command can dump 56 KB into context and waste the entire session.

## BLOCKED commands — do NOT attempt these

### curl / wget — BLOCKED
Any Bash command containing `curl` or `wget` is intercepted and replaced with an error message. Do NOT retry.
Instead use:
- `ctx_fetch_and_index(url, source)` to fetch and index web pages
- `ctx_execute(language: "javascript", code: "const r = await fetch(...)")` to run HTTP calls in sandbox

### Inline HTTP — BLOCKED
Any Bash command containing `fetch('http`, `requests.get(`, `requests.post(`, `http.get(`, or `http.request(` is intercepted and replaced with an error message. Do NOT retry with Bash.
Instead use:
- `ctx_execute(language, code)` to run HTTP calls in sandbox — only stdout enters context

### WebFetch — BLOCKED
WebFetch calls are denied entirely. The URL is extracted and you are told to use `ctx_fetch_and_index` instead.
Instead use:
- `ctx_fetch_and_index(url, source)` then `ctx_search(queries)` to query the indexed content

## REDIRECTED tools — use sandbox equivalents

### Bash (>20 lines output)
Bash is ONLY for: `git`, `mkdir`, `rm`, `mv`, `cd`, `ls`, `npm install`, `pip install`, and other short-output commands.
For everything else, use:
- `ctx_batch_execute(commands, queries)` — run multiple commands + search in ONE call
- `ctx_execute(language: "shell", code: "...")` — run in sandbox, only stdout enters context

### Read (for analysis)
If you are reading a file to **Edit** it → Read is correct (Edit needs content in context).
If you are reading to **analyze, explore, or summarize** → use `ctx_execute_file(path, language, code)` instead. Only your printed summary enters context. The raw file content stays in the sandbox.

### Grep (large results)
Grep results can flood context. Use `ctx_execute(language: "shell", code: "grep ...")` to run searches in sandbox. Only your printed summary enters context.

## Tool selection hierarchy

1. **GATHER**: `ctx_batch_execute(commands, queries)` — Primary tool. Runs all commands, auto-indexes output, returns search results. ONE call replaces 30+ individual calls.
2. **FOLLOW-UP**: `ctx_search(queries: ["q1", "q2", ...])` — Query indexed content. Pass ALL questions as array in ONE call.
3. **PROCESSING**: `ctx_execute(language, code)` | `ctx_execute_file(path, language, code)` — Sandbox execution. Only stdout enters context.
4. **WEB**: `ctx_fetch_and_index(url, source)` then `ctx_search(queries)` — Fetch, chunk, index, query. Raw HTML never enters context.
5. **INDEX**: `ctx_index(content, source)` — Store content in FTS5 knowledge base for later search.

## Subagent routing

When spawning subagents (Agent/Task tool), the routing block is automatically injected into their prompt. Bash-type subagents are upgraded to general-purpose so they have access to MCP tools. You do NOT need to manually instruct subagents about context-mode.

## Output constraints

- Keep responses under 500 words.
- Write artifacts (code, configs, PRDs) to FILES — never return them as inline text. Return only: file path + 1-line description.
- When indexing content, use descriptive source labels so others can `ctx_search(source: "label")` later.

## ctx commands

| Command | Action |
|---------|--------|
| `ctx stats` | Call the `ctx_stats` MCP tool and display the full output verbatim |
| `ctx doctor` | Call the `ctx_doctor` MCP tool, run the returned shell command, display as checklist |
| `ctx upgrade` | Call the `ctx_upgrade` MCP tool, run the returned shell command, display as checklist |
