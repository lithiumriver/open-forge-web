# Feature: Pipeline — Decompose

## Traceability

| Feature ID | Original PRD ID | Description |
|-----------|----------------|-------------|
| PIPE-US-01 | US-03 | Decompose a large PRD into a product vision + feature docs |
| PIPE-FR-01 | PL-01 | Decompose an approved PRD into `product-vision.md` + `features/*.md` |

Approval of the generated artifacts is provided by the shared checkpoint mechanism (AP-01, owned by PRD Chat) applied to this feature's outputs.

> **Scope note (v1.1 reduction):** Agent-team generation (formerly PIPE-FR-02 / US-04) and the downstream Orchestrated Build were removed. The product's output is the PRD or the decomposed PRD (vision + feature docs) — nothing builds the product itself. Decompose is now the terminal stage.

**Product Vision:** [docs/product-vision.md](../product-vision.md)
**Original PRD:** [docs/PRD.md](../PRD.md)

---

## 1. Feature Overview

**Feature Name:** Pipeline — Decompose

**ID Prefix:** PIPE

**Summary:** The optional generation stage that follows an approved PRD: decompose it into a product vision + independent feature documents (via the `forge-decompose-prd` skill prompt). The output is a persisted, approvable artifact set. This is the final stage of the product — a project's terminal deliverable is either the approved PRD (skip-decompose) or the approved decomposition.

**Dependencies:** PRD Chat (which transitively brings Foundation, Access & Admin, Projects & State)

**Priority:** Must

---

## 2. User Stories

| ID | As a... | I want to... | So that... | Priority |
|----|---------|-------------|-----------|----------|
| PIPE-US-01 | Engineer | decompose a large PRD into a product vision + feature docs | features can be understood and planned independently | Must |

---

## 3. Functional Requirements

| ID | Requirement | Priority |
|----|-------------|----------|
| PIPE-FR-01 | Decompose an approved PRD into `product-vision.md` + `features/*.md` using the `forge-decompose-prd` skill prompt | Must |

The generated artifacts are subject to an approval checkpoint (shared mechanism, AP-01). Approval is the terminal state for the project.

---

## 4. UI / Interaction Design

- **Decompose stage** — trigger from an approved PRD; stream the decomposition; render the resulting product vision + feature docs in the artifact viewer; approval checkpoint. Decomposition is offered as optional/recommended — a project may also end at the approved PRD without decomposing.
- Reuses the streaming chat + artifact-viewer + approval-panel patterns established by PRD Chat.

---

## 5. Implementation Tasks

### Phase 1: Decompose
- [x] Wire `forge-decompose-prd` markdown as `system` on the streaming chat endpoint
- [x] Generate + persist product vision and feature documents as artifacts
- [x] Artifact views + approval checkpoint for the decomposition

---

## 6. Testing Strategy

| Level | Scope | Approach |
|-------|-------|----------|
| Unit Tests | Skill-prompt selection, artifact parsing/persistence | Vitest |
| Integration Tests | Approved PRD → decomposition artifacts; approval gates the terminal state | Mock Anthropic (streaming) |

Key test scenarios:
1. Decomposition of an approved PRD produces a product vision and one or more feature docs.
2. Decomposition output must be approved to reach the terminal `decomposed` state (audited).
3. Decompose is optional — a project can terminate at the approved PRD without decomposing (skip-decompose).

---

## 7. Acceptance Criteria

1. An approved PRD can be decomposed into a product vision + feature documents.
2. The decomposition has an approval checkpoint; approval advances the project to the terminal `decomposed` state.
3. Decomposition is optional — a project may end at the approved PRD.
4. The generated documents are exportable (via Projects & State export).

---

## 8. Open Questions

| # | Question | Default Assumption |
|---|----------|--------------------|
| 1 | Should decomposition be offered only above a size threshold? | Offer always; recommend it for large PRDs, matching `forge-decompose-prd` heuristics |
