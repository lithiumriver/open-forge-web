# Feature: Foundation

## Traceability

| Feature ID | Original PRD ID | Description |
|-----------|----------------|-------------|
| FOUND-task | PRD §14 Phase 1 | Project scaffolding, container host, DB schema, server Anthropic client, Forge skill loaders |
| (enables) | NF-06 | Maintainable single-codebase TypeScript app |

**Product Vision:** [docs/product-vision.md](../product-vision.md)
**Original PRD:** [docs/PRD.md](../PRD.md)

---

## 1. Feature Overview

**Feature Name:** Foundation

**ID Prefix:** FOUND

**Summary:** The scaffolding every other feature builds on — a Next.js (App Router, TypeScript) app running on a container host, a Postgres schema, the server-side Anthropic client, and the loaders that read the Forge skill markdown used as system prompts. No user-facing behavior of its own; it is an explicit, tracked deliverable so the platform is stood up once and correctly.

**Dependencies:** None (foundation)

**Priority:** Must

---

## 2. User Stories

No direct user stories — this feature is infrastructure enabling all others. It underpins US-01 through US-12.

---

## 3. Functional Requirements

This feature carries no functional requirements of its own; it establishes the platform against which all other features' requirements are implemented. Cross-cutting NFRs (NF-06 maintainability) and the tech-stack decisions live in the product vision (§6).

---

## 4. UI / Interaction Design

Minimal: an app shell (header, nav, empty project list placeholder) and a health/status page. Real UI arrives with later features.

---

## 5. Implementation Tasks

### Phase 1: Scaffold & CI
- [ ] Scaffold Next.js (App Router, TypeScript)
- [ ] Configure lint, format, test (Vitest/Jest), and CI
- [ ] Containerize the app (Dockerfile) and document the container-host deploy target

### Phase 2: Data & Config
- [ ] Define Postgres schema: `users`, `projects`, `artifacts`, `usage`, `audit` (migrations)
- [ ] Wire DB connection + migration tooling (Prisma or equivalent)
- [ ] Server env config: `ANTHROPIC_API_KEY` (server-only), DB URL, secrets handling

### Phase 3: Anthropic & Forge plumbing
- [ ] Server-side Anthropic client in `lib/anthropic` (Messages; Managed Agents stub behind a flag)
- [ ] `lib/forge` loaders that read Forge skill markdown verbatim for use as system prompts
- [ ] App shell + health/status route

---

## 6. Testing Strategy

| Level | Scope | Approach |
|-------|-------|----------|
| Unit Tests | Skill-prompt loaders, config, DB helpers | Vitest/Jest |
| Integration Tests | DB migrations apply cleanly; Anthropic client constructs; health route responds | CI |

Key test scenarios:
1. Migrations create all tables from a clean database.
2. Forge skill markdown loads verbatim (byte-stable, cacheable prefix).
3. The Anthropic client initializes from server env without leaking the key to the client bundle.

---

## 7. Acceptance Criteria

1. The app builds, lints, tests, and deploys to a container host.
2. Postgres schema (`users`, `projects`, `artifacts`, `usage`, `audit`) is created via migrations.
3. The server-side Anthropic client is available to route handlers and the key is never in the client bundle.
4. Forge skill markdown loads verbatim through `lib/forge` and is usable as a system prompt.

---

## 8. Open Questions

| # | Question | Default Assumption |
|---|----------|--------------------|
| 1 | ORM/migration tool choice? | Prisma (typed, migrations); revisit if it constrains streaming/routing |
| 2 | Managed Agents plumbing in Foundation or deferred to Orchestrated Build? | Stub the CMA client behind a feature flag in Foundation; full wiring lands in BUILD (v1.1) |
