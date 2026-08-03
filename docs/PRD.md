# Forge Web — Product Requirements Document

## 1. Overview

**Product Name:** Forge Web (working title)

**Summary:** A hosted, multi-user web application that reproduces the PRD-authoring part of the Agent Forge CLI experience as a team-facing chat product. A user describes an idea in a chat interface; the app asks clarifying questions; it generates a structured 21-section PRD; then, optionally, decomposes the PRD into a product vision + independent feature documents. Every generated artifact is human-approved, and all artifacts are exportable. **The output is the PRD or the decomposed PRD — the product does not build software.**

**Target Platform:** Web app (desktop-first, responsive). Next.js (App Router) + React + TypeScript on a **container host** (Fly.io / Render / Cloud Run / ECS) so long-lived SSE streams run without serverless timeouts. Server-side calls to the Anthropic Messages API.

**Key Constraints:**
- Single company-owned Anthropic API key, used server-side for all users; per-user usage metering in-app.
- Company SSO (Microsoft Entra ID / OIDC) for authentication.
- Human approval checkpoints on every generated artifact.
- Pure Messages API — no code execution, no sandbox, no GitHub, no Managed Agents.
- v1 scale target: fewer than 10 users, a handful of concurrent projects.

---

## 2. Version History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 0.1 (draft) | 2026-07-11 | Forge Web team | Initial PRD draft from requirements interview |
| 0.2 (draft) | 2026-07-11 | Forge Web team | Release cut; resolved hosting (container), GitHub App, existing-repo-only |
| 0.3 | 2026-07-27 | Forge Web team | Scope reduction — removed agent-team generation + Orchestrated Build (banner over the v0.2 body) |
| 1.0 | 2026-07-27 | Forge Web team | Full rewrite to the reduced scope: PRD authoring + optional decompose only; pure Messages API |

---

## 3. Goals and Non-Goals

### 3.1 Goals
- Let a non-CLI teammate go from "an idea" to a reviewed PRD entirely in a browser chat.
- Reproduce the Forge authoring flow: **PRD → (optional) decompose into a product vision + feature docs**.
- Persist projects and artifacts per user, resumable across sessions; export artifacts as Markdown / zip.
- Keep a human in the loop: every generated artifact is explicitly approved before the project advances.
- Stay within a single company Anthropic API key with per-user usage visibility and limits.

### 3.2 Non-Goals
- **Not** a general-purpose Claude chat client — scoped to PRD authoring + decomposition.
- **Does not build the product** — no agent-team generation, no code generation, no orchestrated build.
- **No GitHub integration and no Managed Agents** — the app never writes code, mounts a repo, or opens a PR.
- **Not** a real-time collaborative editor (no simultaneous multi-user editing of one project in v1).
- **Not** a billing/marketplace product; usage limits are internal guardrails, not invoicing.

---

## 4. User Stories / Personas

### 4.1 Personas

| Persona | Description | Key Needs |
|---------|-------------|-----------|
| Product lead ("Sam") | Owns the idea; not a heavy CLI user | Turn a rough concept into a rigorous PRD via guided Q&A |
| Engineer ("Riya") | Consumes the PRD / decomposition | A trustworthy PRD and a clear split into vision + feature docs |
| Team admin ("Alex") | Manages access and cost | SSO control, per-user usage/limits, audit of what was generated |

### 4.2 User Stories

| ID | As a... | I want to... | So that... | Priority |
|----|---------|-------------|-----------|----------|
| US-01 | Product lead | describe an idea in chat and be asked clarifying questions | I produce a complete PRD without knowing the format | Must |
| US-02 | Product lead | review and edit the generated PRD before anything else runs | it reflects my intent | Must |
| US-03 | Engineer | decompose an approved PRD into a product vision + feature docs | features can be understood and planned independently | Must |
| US-04 | Any user | return to a project later and resume from the last checkpoint | work survives across sessions/machines | Must |
| US-05 | Any user | export a PRD / feature docs as Markdown or zip | artifacts are usable outside the app | Should |
| US-06 | Admin | sign users in with company Microsoft Entra ID SSO | access is controlled centrally | Must |
| US-07 | Admin | see per-user token usage and set limits | cost stays bounded on one API key | Should |

---

## 5. Research Findings

The core technical question was **how the web service should drive Claude to generate the artifacts**. Because the product only produces documents (a PRD and its decomposition) and never executes code, the answer is simple.

**Decision — pure Messages API.** All generation uses the Anthropic **Messages API** with streaming, feeding each Forge skill's markdown (`forge-build-prd`, `forge-decompose-prd`) as the system prompt (loaded verbatim so the stable prefix is prompt-cached). There is no code execution, no sandbox, and therefore **no Managed Agents, Claude Agent SDK, or GitHub dependency** — those were only needed by a build phase that is out of scope.

**Model choice:** default `claude-opus-4-8` for all generation (most capable Opus tier, 1M context, adaptive thinking). Haiku/Fable per-stage tuning deferred to v2.

**Live validation:** the real-model path was exercised end-to-end (`tests/e2e-live.integration.test.ts`) — the live model produced a 21-section PRD, a product vision, and multiple feature docs, all accepted by the parsers and persistence.

---

## 6. Concept

### 6.1 Core Loop / Workflow

```
1. Sign in (Microsoft Entra ID SSO)
2. New project → chat: describe the idea
3. App asks clarifying questions (Messages API + forge-build-prd system prompt)
4. App generates the 21-section PRD  ──▶ [APPROVAL] review/edit/approve
5. (optional) Decompose ──▶ product vision + feature docs  ──▶ [APPROVAL]
6. Export any artifact as Markdown / the project as a zip
   Project state persists; resume from the last checkpoint at any time.
```

### 6.2 Success / Completion Criteria
"Done" for a project is an approved PRD (`prd_ready`) or, if the user chose to decompose, an approved product vision + feature docs (`decomposed`) — with a record of every approval and the ability to export.

---

## 7. Technical Architecture

### 7.1 Technology Stack

| Component | Technology | Version notes |
|-----------|-----------|---------------|
| Hosting | Container host (Fly.io / Render / Cloud Run / ECS) | Long-lived SSE without serverless timeouts |
| Framework | Next.js (App Router) + React + TypeScript | Next 16, React 19 |
| Streaming to browser | Route Handlers streaming SSE / ReadableStream | Server → client token streaming |
| Anthropic SDK | `@anthropic-ai/sdk` | Messages API (streaming, prompt caching) |
| AI — all generation | Messages API | `claude-opus-4-8` |
| Auth | NextAuth (Auth.js v5), Microsoft Entra ID / OIDC | JWT sessions (Prisma 7 ≠ `@auth/prisma-adapter`) |
| Database | Postgres + Prisma 7 | Projects, artifacts, usage, audit |
| Secrets | Server env `ANTHROPIC_API_KEY` (+ `AUTH_*`) | Never sent to browser |

### 7.2 Project Structure

```
app/
  signin/ · admin/ · projects/[id]/
  api/
    chat/                              # PRD clarifying conversation (SSE)
    projects/[id]/prd/*                # PRD generate / approve / sections
    projects/[id]/decompose/*          # decompose generate / approve
    projects/[id]/{artifacts,audit,export,resume}
lib/
  anthropic/   # Messages client, config, usage, errors (server-only)
  forge/       # verbatim skill-prompt loaders (forge-build-prd, forge-decompose-prd)
  prd/ · pipeline/            # PRD + decompose generation, parse, approval
  projects/    # artifacts, audit, state machine, resume, export, ownership
  usage/ + limits.ts          # token metering + limits
components/    # chat UI, approval panels, artifact viewers
prisma/        # schema + migrations
```

### 7.3 Key APIs / Interfaces

| Interface | Purpose |
|-----------|---------|
| `POST /api/chat` | Stream the PRD clarifying conversation |
| `POST /api/projects/[id]/prd/generate` | Stream full PRD generation; persist as a versioned artifact |
| `POST /api/projects/[id]/prd/approve` | Approval checkpoint; advances `draft → prd_ready` |
| `POST /api/projects/[id]/decompose/generate` | Stream decomposition into vision + feature docs |
| `POST /api/projects/[id]/decompose/approve` | Approval checkpoint; advances `prd_ready → decomposed` |
| `GET /api/projects/[id]/export` | Export artifacts as Markdown / zip |

---

## 8. Functional Requirements

**Chat & PRD (CH)**

| ID | Requirement | Priority |
|----|-------------|----------|
| CH-01 | Streaming chat interface for describing an idea | Must |
| CH-02 | Ask clarifying questions using the `forge-build-prd` skill prompt | Must |
| CH-03 | Generate a structured 21-section PRD as Markdown | Must |
| CH-04 | Let the user edit the generated PRD in-app before approval | Must |
| CH-05 | Iterative refinement (regenerate a section, follow-up questions) | Should |

**Decompose (PL)**

| ID | Requirement | Priority |
|----|-------------|----------|
| PL-01 | Decompose an approved PRD into a product vision + `features/*` docs via `forge-decompose-prd` | Must |

**Approvals (AP)**

| ID | Requirement | Priority |
|----|-------------|----------|
| AP-01 | Require explicit approval of each generated artifact; approval advances the project state and is audited | Must |

**Projects & State (PR)**

| ID | Requirement | Priority |
|----|-------------|----------|
| PR-01 | Persist projects and versioned artifacts per user | Must |
| PR-02 | Resume a project from its last checkpoint | Must |
| PR-03 | Export artifacts as Markdown / zip | Should |
| PR-04 | Per-project audit log of approvals and significant actions | Should |

**Admin & Usage (AD)**

| ID | Requirement | Priority |
|----|-------------|----------|
| AD-01 | Authenticate via Microsoft Entra ID SSO / OIDC | Must |
| AD-02 | Meter token usage per user against the company key | Should |
| AD-03 | Enforce admin-configurable per-user usage limits | Should |

---

## 9. Non-Functional Requirements

| ID | Requirement | Priority |
|----|-------------|----------|
| NF-01 | First token of a chat response visible in < 3s under normal load | Should |
| NF-02 | Long generations must stream (never a single blocking request) | Must |
| NF-03 | Support ~10 users and a few concurrent generations without degradation | Must |
| NF-04 | A dropped generation stream leaves a consistent thread (partial pruned, nothing mis-metered) | Must |
| NF-05 | Graceful, typed error handling for Anthropic 429/5xx | Must |
| NF-06 | Maintainable single-codebase TypeScript app | Should |

---

## 10. Security and Privacy

| ID | Requirement | Priority |
|----|-------------|----------|
| SP-01 | `ANTHROPIC_API_KEY` lives only in server env; never sent to the browser | Must |
| SP-03 | Restrict access to authenticated company SSO users only | Must |
| SP-06 | Audit log of who approved / generated what, per project | Should |
| SP-07 | Do not persist secrets in generated artifacts or audit details | Must |

**Data handled:** user-authored ideas, generated PRDs / decompositions, per-user usage. No end-customer PII expected; company-internal tool limited to SSO users. (SP-02/04/05 concerned GitHub tokens and code execution and were removed with the build scope.)

---

## 11. Accessibility

| ID | Requirement | Priority |
|----|-------------|----------|
| ACC-01 | Target WCAG 2.1 AA for the chat and approval UI | Should |
| ACC-02 | Full keyboard operability, including approval controls | Should |
| ACC-03 | Screen-reader labels for streaming messages and status changes | Should |
| ACC-04 | Sufficient color contrast; don't encode approval state by color alone | Should |

---

## 12. User Interface / Interaction Design

- **Project list** — cards with lifecycle status (`draft` / `prd_ready` / `decomposed`).
- **Project workspace** — left: streaming chat thread; right: editable Markdown artifact viewer (PRD, then vision/feature docs) with per-section regenerate.
- **Approval checkpoints** — a blocking panel between stages ("Approve PRD to continue" / "Approve decomposition"), with edit + regenerate.
- **Decompose** — offered as recommended-but-optional after the PRD is approved; a project may end at the approved PRD.
- **Admin** — sign-in screen; dashboard of per-user usage + limit controls.

---

## 13. System States / Lifecycle

Project states: `draft → prd_ready → (decomposed)`. Terminal deliverable is the approved PRD (`prd_ready`, skip-decompose) or the approved decomposition (`decomposed`). Errors surface as a non-terminal `error` overlay on the current state with retry.

> The Prisma enum retains the former build states (`agents_ready`, `building`, `build_paused`, `pr_open`, `complete`) and the `agent` artifact kind as **reserved/unused** values (no transition reaches them) to avoid a fragile enum-drop migration.

---

## 14. Implementation Phases

All phases below are **complete** (the app is built).

### Phase 1: Foundation — [x]
- [x] Next.js/TS scaffold, CI (lint/format/typecheck/build), container Dockerfile, Postgres + Prisma tooling, `lib/anthropic` + `lib/forge`

### Phase 2: Access & Admin — [x]
- [x] Microsoft Entra ID SSO, route protection, `users`; per-user usage metering; admin-configurable limits + dashboard

### Phase 3: Projects & State — [x]
- [x] Project CRUD, state machine, versioned artifacts, resume, Markdown/zip export, audit log

### Phase 4: PRD Chat — [x]
- [x] Streaming `/api/chat`, PRD generation + editing + section regenerate, approval checkpoint

### Phase 5: Pipeline (Decompose) — [x]
- [x] Streaming decompose → vision + feature docs, approval checkpoint (terminal); skip-decompose supported

---

## 15. Testing Strategy

| Level | Scope | Approach |
|-------|-------|----------|
| Unit | Parsers, state machine, usage/limits, prompt loaders | Vitest |
| Integration (DB-gated) | Auth, persistence/resume, generation → parse → persist, approvals | Postgres via `RUN_DB_TESTS`; mock Anthropic SDK |
| Live end-to-end | Real model → parser → DB across idea → PRD → decompose | `tests/e2e-live.integration.test.ts`, gated `RUN_LIVE_E2E=1` |

Key scenarios: clarifying loop → 21-section PRD; edits persist across reload; section regenerate is non-destructive; the pipeline is locked until the PRD is approved (audited); decomposition produces a vision + ≥1 feature doc; skip-decompose (`prd_ready` terminal); per-user scoping; over-limit hard block; dropped-stream recovery.

---

## 16. Analytics / Success Metrics

| Metric | Target | Measurement |
|--------|--------|-------------|
| Idea → approved PRD completion rate | > 70% of started projects | DB state counts |
| PRDs decomposed | Track baseline | DB state counts |
| Median time idea → PRD | < 15 min | Timestamps |
| Per-user monthly token spend | Within admin-set limits | Usage table |

---

## 17. Acceptance Criteria

1. A user signs in with Microsoft Entra ID SSO and creates a project.
2. Chatting an idea yields clarifying questions and a complete, editable 21-section PRD.
3. The PRD must be approved before decomposition can run; approval is audited.
4. Decomposition produces a persisted, approvable product vision + feature docs; decompose is optional.
5. Artifacts and progress persist per user; a project resumes from its last checkpoint.
6. Artifacts export as Markdown and as a project zip.
7. The Anthropic key is never exposed client-side; per-user usage is metered and limits are enforced.

---

## 18. Dependencies and Risks

### 18.1 Dependencies

| Dependency | Type | Risk if Unavailable | Mitigation |
|------------|------|---------------------|------------|
| Anthropic Messages API | API | Core generation down | SDK auto retry/backoff; status monitoring |
| Microsoft Entra ID SSO / OIDC | Service | No login | Break-glass admin access path |
| Postgres | Service | No persistence | Managed provider with backups |

### 18.2 Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Single API key rate limits under concurrent generation | Low | Medium | Per-user limits; monitor 429s |
| Cost overrun on large PRDs | Low | Medium | Usage metering + per-user caps |
| Prompt/skill drift from CLI Forge | Low | Medium | Load skill markdown verbatim; version it |

---

## 19. Future Considerations

| Item | Description | Potential Version |
|------|-------------|-------------------|
| Per-user Claude auth / BYO key | Bill usage to individuals | v2 |
| Feature-PRD authoring (`forge-build-feature-prd`) | Add scoped feature PRDs to an existing project | v2 |
| Team collaboration on one project | Shared editing, comments | v2 |
| Model selection per stage (Haiku/Fable) | Cost/quality tuning | v2 |
| Scale beyond ~50 users | Queuing, autoscaling | v3 |

---

## 20. Open Questions

| # | Question | Default Assumption |
|---|----------|--------------------|
| 1 | Exact usage-limit policy (tokens/day vs month per user)? | Admin-configurable; calendar-month-to-date default |
| 2 | Should editing an approved artifact re-lock the pipeline for *trivial* edits? | Version-strict re-lock on any edit (current behavior) |
| 3 | Tighten `AUTH_ALLOWED_EMAIL_DOMAINS` before production? | Currently defaults to any account the tenant admits |

---

## 21. Glossary

| Term | Definition |
|------|------------|
| Agent Forge | The Claude Code plugin (skills) whose authoring flow this app reproduces |
| Forge skill | `forge-build-prd` or `forge-decompose-prd` (the two this product uses) |
| PRD | Product Requirements Document — the primary artifact |
| Decompose | Split a PRD into a product vision + independent feature docs |
| Messages API | Anthropic's `/v1/messages` endpoint — used for all generation |
| Approval checkpoint | A blocking gate where a human approves a generated artifact |
| Artifact | A persisted, versioned generated document (PRD, vision, or feature doc) |
