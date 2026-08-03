# Feature: PRD Chat

## Traceability

| Feature ID | Original PRD ID | Description |
|-----------|----------------|-------------|
| PRD-US-01 | US-01 | Describe an idea in chat and be asked clarifying questions |
| PRD-US-02 | US-02 | Review and edit the generated PRD before anything else runs |
| PRD-FR-01 | CH-01 | Streaming chat interface for describing an idea |
| PRD-FR-02 | CH-02 | Ask clarifying questions using the `forge-build-prd` skill prompt |
| PRD-FR-03 | CH-03 | Generate a structured PRD (21-section Forge format) as Markdown |
| PRD-FR-04 | CH-04 | Let the user edit the generated PRD in-app before approval |
| PRD-FR-05 | CH-05 | Support iterative refinement (regenerate section, follow-ups) |
| PRD-FR-06 | AP-01 | Require explicit approval of the PRD before the next stage |

**Product Vision:** [docs/product-vision.md](../product-vision.md)
**Original PRD:** [docs/PRD.md](../PRD.md)

---

## 1. Feature Overview

**Feature Name:** PRD Chat

**ID Prefix:** PRD

**Summary:** The core v1 experience — a streaming chat where a user describes an idea, is asked clarifying questions (driven by the `forge-build-prd` skill prompt), and receives a complete, editable 21-section PRD. The user can refine iteratively and must explicitly approve the PRD before decomposition or agent generation can run.

**Dependencies:** Foundation, Access & Admin, Projects & State

**Priority:** Must

---

## 2. User Stories

| ID | As a... | I want to... | So that... | Priority |
|----|---------|-------------|-----------|----------|
| PRD-US-01 | Product lead | describe an idea in chat and be asked clarifying questions | I produce a complete PRD without knowing the format | Must |
| PRD-US-02 | Product lead | review and edit the generated PRD before anything else runs | it reflects my intent | Must |

---

## 3. Functional Requirements

| ID | Requirement | Priority |
|----|-------------|----------|
| PRD-FR-01 | Provide a streaming chat interface for describing an idea | Must |
| PRD-FR-02 | Ask clarifying questions using the `forge-build-prd` skill prompt as system prompt | Must |
| PRD-FR-03 | Generate a structured PRD (the 21-section Forge format) as Markdown | Must |
| PRD-FR-04 | Let the user edit the generated PRD in-app before approval | Must |
| PRD-FR-05 | Support iterative refinement (regenerate a section, follow-up questions) | Should |
| PRD-FR-06 | Require explicit approval of the PRD before the next stage (decompose/agents) | Must |

---

## 4. UI / Interaction Design

- **Chat thread (left)** — streaming messages; input for the idea and answers to clarifying questions.
- **Artifact viewer/editor (right)** — the generated PRD rendered as editable Markdown; per-section regenerate.
- **Approval checkpoint** — a blocking "Approve PRD to continue" panel with edit + regenerate before the pipeline (decompose/agents) unlocks.

---

## 5. Implementation Tasks

### Phase 1: Streaming chat
- [ ] `POST /api/chat` streaming endpoint (Messages API, `client.messages.stream`)
- [ ] Load `forge-build-prd` markdown as `system`; prompt-cache the stable prefix
- [ ] Chat UI with token streaming; persist turns to the project (via Projects & State)

### Phase 2: PRD generation & editing
- [ ] Clarifying-question loop until enough context, then generate the 21-section PRD
- [ ] Persist the PRD artifact; render in the editable Markdown viewer
- [ ] In-app edit; save edits back to the artifact

### Phase 3: Refine & approve
- [ ] Iterative refinement (regenerate section, follow-up questions)
- [ ] PRD approval checkpoint that gates the next stage (records to audit log)

---

## 6. Testing Strategy

| Level | Scope | Approach |
|-------|-------|----------|
| Unit Tests | Prompt assembly, section-regenerate logic | Vitest/Jest |
| Integration Tests | `/api/chat` streams; clarifying loop → PRD; edits persist; approval gates the pipeline | Mock Anthropic (streaming) |

Key test scenarios:
1. Describing an idea yields clarifying questions, then a complete 21-section PRD.
2. Edits to the PRD persist and survive reload.
3. Regenerating one section leaves the rest intact.
4. The pipeline (decompose/agents) is locked until the PRD is approved; approval is audited.
5. A dropped chat stream recovers without corrupting the thread.

---

## 7. Acceptance Criteria

1. A user chats an idea, is asked clarifying questions, and receives a complete editable PRD.
2. The PRD renders in the 21-section Forge format and is editable in-app.
3. Iterative refinement (section regenerate, follow-ups) works.
4. The next stage cannot run until the user explicitly approves the PRD.

---

## 8. Open Questions

| # | Question | Default Assumption |
|---|----------|--------------------|
| 1 | Use structured outputs to guarantee PRD shape, or free-form Markdown? | Free-form Markdown driven by the skill prompt; consider structured outputs if shape drifts |
| 2 | How much clarifying-question autonomy before generating? | Follow the `forge-build-prd` skill's own stopping heuristic |
| 3 | Section-level regenerate granularity? | By top-level numbered section; finer granularity later |
