# Feature: Projects & State

## Traceability

| Feature ID | Original PRD ID | Description |
|-----------|----------------|-------------|
| PROJ-US-01 | US-07 | Return to a project later and resume from the last checkpoint |
| PROJ-US-02 | US-10 | Export artifacts as Markdown |
| PROJ-FR-01 | PR-01 | Persist projects, artifacts, and build progress per user |
| PROJ-FR-02 | PR-02 | Resume a project from its last checkpoint |
| PROJ-FR-03 | PR-03 | Export artifacts as Markdown / zip |
| PROJ-FR-04 | PR-04 | Show an audit log of approvals and actions per project |

**Product Vision:** [docs/product-vision.md](../product-vision.md)
**Original PRD:** [docs/PRD.md](../PRD.md)

---

## 1. Feature Overview

**Feature Name:** Projects & State

**ID Prefix:** PROJ

**Summary:** The persistence and lifecycle backbone for the whole app — projects, their generated artifacts (PRD, vision, feature docs, agents), and build progress are stored per user and resumable across sessions and machines. Also provides artifact export and a per-project audit log of approvals and actions. Other features read/write project state through this feature.

**Dependencies:** Foundation, Access & Admin

**Priority:** Must

---

## 2. User Stories

| ID | As a... | I want to... | So that... | Priority |
|----|---------|-------------|-----------|----------|
| PROJ-US-01 | Any user | return to a project later and resume from the last checkpoint | work survives across sessions/machines | Must |
| PROJ-US-02 | Any user | export a PRD / feature docs as Markdown | artifacts are usable outside the app | Should |

---

## 3. Functional Requirements

| ID | Requirement | Priority |
|----|-------------|----------|
| PROJ-FR-01 | Persist projects, artifacts, and build progress per user | Must |
| PROJ-FR-02 | Resume a project from its last checkpoint (project state machine) | Must |
| PROJ-FR-03 | Export artifacts as Markdown / zip | Should |
| PROJ-FR-04 | Show an audit log of approvals and actions per project | Should |

---

## 4. UI / Interaction Design

- **Project list** — cards showing status per the lifecycle (`draft` → `prd_ready` → `decomposed` → `agents_ready` → `building` → `build_paused` → `pr_open` → `complete`).
- **Project workspace shell** — hosts the chat (PRD Chat feature) and an artifact viewer/editor pane; a resume affordance restores the last checkpoint.
- **Export** — download a single artifact as Markdown or the whole project's `docs/` as a zip.
- **Audit log** — a per-project chronological list of approvals and actions (who/what/when).

---

## 5. Implementation Tasks

### Phase 1: Project lifecycle
- [ ] Project CRUD (`POST/GET /api/projects`), scoped to the owning user
- [ ] Implement the project state machine and status transitions
- [ ] Project list UI + project workspace shell

### Phase 2: Artifacts & resume
- [ ] Artifact model (PRD, vision, features, agents) persisted and versioned
- [ ] Resume: load a project into its last checkpoint state
- [ ] Export artifacts as Markdown / zip

### Phase 3: Audit log
- [ ] Record approvals and significant actions into the `audit` table
- [ ] Per-project audit log view

---

## 6. Testing Strategy

| Level | Scope | Approach |
|-------|-------|----------|
| Unit Tests | State machine transitions, export serialization | Vitest/Jest |
| Integration Tests | Create → persist → reload resumes at the correct checkpoint; audit rows written on approval | DB + mock auth |

Key test scenarios:
1. A project reloaded in a new session resumes at its last checkpoint state.
2. Only the owning user can access a project's artifacts and state.
3. Exporting produces valid Markdown / a zip of `docs/`.
4. Each approval writes an audit entry with actor, action, and timestamp.

---

## 7. Acceptance Criteria

1. Projects, artifacts, and progress persist per user and survive restarts.
2. A user resumes any project from exactly its last checkpoint.
3. Artifacts export as Markdown and as a project zip.
4. A per-project audit log records approvals and actions.

---

## 8. Open Questions

| # | Question | Default Assumption |
|---|----------|--------------------|
| 1 | Are generated artifacts also committed into the target repo, or DB-only? | DB is source of truth; optionally commit `docs/` during a build (Vision §16 Q2) |
| 2 | Artifact versioning granularity? | Keep prior versions per artifact so edits/regenerations are recoverable |
| 3 | Storage of artifact bodies — DB text vs. object store? | DB text columns in v1; move to object store only if size warrants |
