# Product Vision: Forge Web

## 1. Overview

**Product Name:** Forge Web (working title)

**Summary:** A hosted, multi-user web application that reproduces the PRD-authoring part of the Agent Forge experience — currently a set of Claude Code CLI skills — as a team-facing chat product. A user describes an idea in a chat interface; the app asks clarifying questions; it generates a structured PRD; then, optionally, decomposes the PRD into a product vision + independent feature documents. Each generated artifact is human-approved, and everything is exportable. **The product's output is the PRD or the decomposed PRD — it does not build software.**

**Target Platform:** Web app (desktop-first, responsive). Next.js (React + TypeScript) on a **container host** (Fly.io / Render / Cloud Run / ECS) so long-lived SSE streams run without serverless timeouts. Server-side calls to the Anthropic Messages API.

**Key Constraints:**
- Single company-owned Anthropic API key, used server-side for all users; per-user usage metering in-app.
- Selectable SSO (Google / Microsoft Entra ID / GitHub / generic OIDC) for authentication.
- Human approval checkpoints on every generated artifact.
- v1 scale target: fewer than 10 users, a handful of concurrent projects.

**Original PRD:** [docs/PRD.md](PRD.md)

---

## 2. Version History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 1.0 | 2026-07-11 | Forge Web team | Initial product vision (decomposed from PRD v0.2) |
| 2.0 | 2026-07-27 | Forge Web team | **Scope reduction:** removed agent-team generation and Orchestrated Build (GitHub + Managed Agents). Product now outputs the PRD or decomposed PRD only; architecture is pure Messages API. |

---

## 3. Goals and Non-Goals

### 3.1 Goals
- Let a non-CLI teammate go from "an idea" to a reviewed PRD entirely in a browser chat.
- Reproduce the Forge authoring flow: **PRD → (optional) decompose into vision + feature docs**.
- Persist projects and artifacts per user, resumable across sessions; export artifacts as Markdown / zip.
- Keep a human in the loop: every generated artifact is explicitly approved.
- Stay within a single company Anthropic API key with per-user usage visibility and limits.

### 3.2 Non-Goals
- **Not** a general-purpose Claude chat client — scoped to PRD authoring + decomposition.
- **Does not build the product** — no agent-team generation, no code generation, no orchestrated build.
- **No GitHub integration and no Managed Agents** — the app never writes code, mounts a repo, or opens a PR.
- **Not** a real-time collaborative editor (no simultaneous multi-user editing of one project in v1).
- **Not** a billing/marketplace product; usage limits are internal guardrails, not invoicing.

---

## 4. Personas

| Persona | Description | Key Needs |
|---------|-------------|-----------|
| Product lead ("Sam") | Owns the idea; not a heavy CLI user | Turn a rough concept into a rigorous PRD via guided Q&A |
| Engineer ("Riya") | Will consume the PRD / decomposition | A trustworthy PRD and a clear decomposition into vision + feature docs |
| Team admin ("Alex") | Manages access and cost | SSO control, per-user usage/limits, audit of what was generated |

---

## 5. Research Findings

The core technical question was **how the web service should drive Claude to generate the artifacts**. Because the product only produces documents (a PRD and its decomposition) and never executes code, the answer is simple:

**Decision — pure Messages API.** All generation uses the Anthropic **Messages API** with streaming, feeding each Forge skill's markdown (`forge-build-prd`, `forge-decompose-prd`) as the system prompt. The stable skill prefix is prompt-cached. There is no code execution, no sandbox, and therefore **no Managed Agents, Agent SDK, or GitHub dependency** — those were only needed by the (now removed) build phase.

**Model choice:** default `claude-opus-4-8` for all generation (most capable Opus tier, 1M context, adaptive thinking). Haiku/Fable per-phase tuning deferred to v2.

**Auth resolution:** all Anthropic calls use the company `ANTHROPIC_API_KEY` server-side, never exposed to the browser.

---

## 6. Technical Architecture

### 6.1 Technology Stack

| Component | Technology | Version notes |
|-----------|-----------|---------------|
| Hosting | Container host (Fly.io / Render / Cloud Run / ECS) | Long-lived SSE without serverless timeouts |
| Framework | Next.js (App Router) + React + TypeScript | Latest stable; verify at build start |
| Streaming to browser | Route Handlers streaming SSE / ReadableStream | Server → client token streaming |
| Anthropic SDK | `@anthropic-ai/sdk` | Messages API (streaming, prompt caching) |
| AI — all generation | Messages API | `claude-opus-4-8` |
| Auth | NextAuth (Auth.js) — selectable Google / Microsoft / GitHub / OIDC | Server-side session cookies |
| Database | Postgres (Neon / Supabase / RDS) | Projects, artifacts, usage, audit |
| Artifact storage | Postgres text columns | Generated Markdown |
| Secrets | Server env `ANTHROPIC_API_KEY` | Never sent to browser |

### 6.2 Project Structure

```
app/                     # Next.js App Router
  signin/                # SSO sign-in
  admin/                 # admin dashboard
  projects/[id]/         # project chat + artifact views
  api/
    chat/route.ts                     # streams the PRD clarifying conversation
    projects/[id]/prd/*               # PRD generate / approve / sections
    projects/[id]/decompose/*         # decompose generate / approve
    projects/[id]/{artifacts,audit,export,resume}
lib/
  anthropic/             # Messages client, config, usage, errors
  forge/                 # skill-prompt loaders (forge-build-prd, forge-decompose-prd)
  prd/                   # PRD generation, sections, approval
  pipeline/              # decompose generation, parse, approval
  projects/              # artifacts, audit, state machine, resume, export, ownership
  usage/ + limits.ts     # token metering + limits
components/              # chat UI, approval panels, artifact viewers
prisma/                  # schema + migrations
```

### 6.3 Key APIs / Interfaces

| Interface | Purpose |
|-----------|---------|
| `POST /api/chat` | Stream the PRD clarifying conversation via the Messages API |
| `POST /api/projects/[id]/prd/generate` | Stream full PRD generation; persist as a versioned artifact |
| `POST /api/projects/[id]/prd/approve` | Approval checkpoint; advances `draft → prd_ready` |
| `POST /api/projects/[id]/decompose/generate` | Stream decomposition into vision + feature docs |
| `POST /api/projects/[id]/decompose/approve` | Approval checkpoint; advances `prd_ready → decomposed` |
| `GET /api/projects/[id]/export` | Export artifacts as Markdown / zip |
| Anthropic Messages API | `client.messages.stream(...)` with skill markdown as `system` |

---

## 7. Non-Functional Requirements

| ID | Requirement | Priority |
|----|-------------|----------|
| NF-01 | First token of a chat response visible in < 3s under normal load | Should |
| NF-02 | Long generations must stream (never a single blocking request) | Must |
| NF-03 | Support ~10 users and a few concurrent generations without degradation | Must |
| NF-04 | A dropped generation stream leaves a consistent thread (partial pruned, nothing mis-metered) | Must |
| NF-05 | Graceful, typed error handling for Anthropic 429/5xx | Must |
| NF-06 | Maintainable single-codebase TypeScript app | Should |

---

## 8. Security and Privacy

| ID | Requirement | Priority |
|----|-------------|----------|
| SP-01 | `ANTHROPIC_API_KEY` lives only in server env; never sent to the browser | Must |
| SP-03 | Restrict access to authenticated company SSO users only | Must |
| SP-06 | Audit log of who approved / generated what, per project | Should |
| SP-07 | Do not persist secrets in generated artifacts or audit details | Must |

**Data handled:** user-authored ideas, generated PRDs / decompositions, per-user usage. No end-customer PII expected. Company-internal tool; access limited to SSO users. (SP-02/SP-04/SP-05 concerned GitHub tokens and code execution and were removed with the build scope.)

---

## 9. Accessibility

| ID | Requirement | Priority |
|----|-------------|----------|
| ACC-01 | Target WCAG 2.1 AA for the chat and approval UI | Should |
| ACC-02 | Full keyboard operability, including approval controls | Should |
| ACC-03 | Screen-reader labels for streaming messages and status changes | Should |
| ACC-04 | Sufficient color contrast; don't encode approval state by color alone | Should |

---

## 10. System States / Lifecycle

Project states: `draft → prd_ready → (decomposed)`. A project's terminal deliverable is either the approved PRD (`prd_ready`, skip-decompose) or the approved decomposition (`decomposed`). Errors surface as a non-terminal `error` overlay on the current state with retry.

> The Prisma enum retains the former build states (`agents_ready`, `building`, `build_paused`, `pr_open`, `complete`) and the `agent` artifact kind as **reserved/unused** values — no transition reaches them — to avoid a fragile enum-drop migration.

---

## 11. Analytics / Success Metrics

| Metric | Target | Measurement Method |
|--------|--------|--------------------|
| Idea → approved PRD completion rate | > 70% of started projects | DB state counts |
| PRDs decomposed | Track baseline | DB state counts |
| Median time idea → PRD | < 15 min | Timestamps |
| Per-user monthly token spend | Within admin-set limits | Usage table |

---

## 12. Dependencies and Risks

### 12.1 Dependencies

| Dependency | Type | Risk if Unavailable | Mitigation |
|------------|------|---------------------|------------|
| Anthropic Messages API | API | Core chat/generation down | Retry/backoff (SDK auto); status monitoring |
| Microsoft Entra ID SSO / OIDC | Service | No login | Break-glass admin access path |
| Postgres | Service | No persistence | Managed provider with backups |

### 12.2 Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Single API key rate limits under concurrent generation | Low | Medium | Per-user limits; monitor 429s |
| Cost overrun on large PRDs | Low | Medium | Usage metering + per-user caps |
| Prompt/skill drift from CLI Forge | Low | Medium | Load skill markdown verbatim; version it |

---

## 13. Future Considerations

| Item | Description | Potential Version |
|------|-------------|-------------------|
| Per-user Claude auth / BYO key | Bill usage to individuals | v2 |
| Team collaboration on one project | Shared editing, comments | v2 |
| Model selection per stage (Haiku/Fable) | Cost/quality tuning | v2 |
| Feature-PRD authoring (`forge-build-feature-prd`) | Add scoped feature PRDs to an existing project | v2 |
| Scale beyond ~50 users | Queuing, autoscaling | v3 |

---

## 14. Features

| # | Feature | File | Dependencies | Priority |
|---|---------|------|-------------|----------|
| 1 | Foundation | [features/foundation.md](features/foundation.md) | None | Must |
| 2 | Access & Admin | [features/access-admin.md](features/access-admin.md) | Foundation | Must (SSO) / Should (usage) |
| 3 | Projects & State | [features/projects-state.md](features/projects-state.md) | Foundation, Access & Admin | Must |
| 4 | PRD Chat | [features/prd-chat.md](features/prd-chat.md) | Foundation, Access & Admin, Projects & State | Must |
| 5 | Pipeline: Decompose | [features/pipeline-decompose.md](features/pipeline-decompose.md) | PRD Chat | Must |

### Feature Dependency Graph

```
Foundation (FOUND)
├── Access & Admin (ADMIN)
└── Projects & State (PROJ)              ← requires Access & Admin
        └── PRD Chat (PRD)                ← requires Access & Admin + Projects
              └── Pipeline: Decompose (PIPE)   ← terminal
```

Execution order: **Foundation → (Access & Admin ∥ Projects & State) → PRD Chat → Pipeline: Decompose**.

---

## 15. Glossary

| Term | Definition |
|------|------------|
| Agent Forge | The existing Claude Code plugin (skills) this app reproduces the authoring flow of |
| Forge skill | `forge-build-prd` or `forge-decompose-prd` (the two used by this product) |
| PRD | Product Requirements Document — the primary artifact |
| Decompose | Split a PRD into a product vision + independent feature docs |
| Messages API | Anthropic's `/v1/messages` endpoint — used for all generation |
| Approval checkpoint | A blocking gate where a human approves a generated artifact |
| Artifact | A persisted, versioned generated document (PRD, vision, or feature doc) |

---

## 16. Open Questions

| # | Question | Default Assumption |
|---|----------|--------------------|
| 1 | Where do generated artifacts live — DB text only, or also downloadable? | DB is source of truth; export produces Markdown / zip |
| 2 | Exact usage-limit policy (tokens/day per user)? | Admin-configurable; sensible default TBD |
