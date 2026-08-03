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
```

## CI gates — all four must pass (this is the #1 gotcha)

CI runs **`lint` + `format:check` + `typecheck` + `build`**, plus tests with `RUN_DB_TESTS=1`. A passing `npm test` is **not** sufficient:

- **`format:check`** is a gate. Prettier drift silently breaks CI even when everything else is green. Run it before committing; `npm run format:check` (or `npx prettier --write <files>`).
- **DB-gated tests:** `npm test` **skips** the live-DB, `*.integration.test.ts`, and bundle suites. CI runs them against a Postgres service via `RUN_DB_TESTS=1`. To run them locally: `RUN_DB_TESTS=docker npm test` (spins an ephemeral `postgres:17`, needs Docker). Always verify DB suites before claiming CI-green.

## Environment

Server-only env via `lib/env.ts` (lazy getters — validated on first access, not import). Copy `.env.example` → `.env` (gitignored). Required: `ANTHROPIC_API_KEY`, `DATABASE_URL`, `AUTH_SECRET`. **SSO is selectable** — set at least one provider's vars (`AUTH_GOOGLE_*`, `AUTH_MICROSOFT_ENTRA_ID_*`, `AUTH_GITHUB_*`, or `AUTH_OIDC_*`); `lib/auth-providers.ts` enables each provider only when its vars are present, so all are optional. `AUTH_ALLOWED_EMAIL_DOMAINS` is **fail-closed in production** (unset in prod → all sign-ins refused; see `evaluateSignIn`). `npm run build` needs `AUTH_SECRET` (+ DB + Anthropic) placeholders because the root layout is session-aware; provider vars are not needed at build.

## Architecture & conventions

- **`lib/<domain>/` pairs with `app/api/...` routes.** Domains: `anthropic` (Messages client — the ONLY place the SDK/key lives, server-only), `forge` (verbatim skill-prompt loaders), `prd`, `pipeline` (decompose), `projects` (artifacts, audit, state-machine, resume, export, ownership), `usage` + `limits`, `auth`.
- **Streaming:** SSE Route Handlers (`runtime="nodejs"`, `force-dynamic`); reuse the `create-streaming-route` and `implement-approval-checkpoint` skill patterns. Never call Anthropic or touch secrets from client components.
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
