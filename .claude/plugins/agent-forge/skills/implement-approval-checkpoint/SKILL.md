---
name: implement-approval-checkpoint
description: >
  Use when a stage or action must be human-approved before proceeding — artifact approvals
  (PRD, vision, features, agents) and build-time tool/branch/PR approvals. Establishes the
  consistent, audited approval gate Forge Web uses across the pipeline and build.
---

# Skill: Implement an Approval Checkpoint

Add a blocking, audited approval gate so the next stage or action cannot proceed until a human explicitly approves — the core human-in-the-loop guarantee of Forge Web.

---

## Process

### Step 1: Identify the gate type

- **Artifact approval** (PRD Chat, Pipeline): the project state must not advance (e.g. `prd_ready → decomposed`) until the user approves the generated artifact.
- **Action approval** (Orchestrated Build): a tool/code action, branch push, or PR must not execute until the user allows it. For CMA tool actions this maps to the `always_ask` policy → `user.tool_confirmation` allow/deny.

### Step 2: Block until decision

Represent the gate as an explicit state the flow waits on. Do not proceed on a default; require an affirmative approval.

```typescript
// Artifact gate: advance state only on approval
async function approveArtifact(projectId: string, artifactId: string, user: User) {
  await audit.record(projectId, user, "approve", { artifactId });   // SP-06
  await projects.transition(projectId, /* next state */);           // state machine advances
}

// Action gate (CMA): relay the user's decision to the session
async function confirmToolUse(sessionId: string, toolUseId: string, decision: "allow" | "deny", reason?: string) {
  await anthropic.sendToolConfirmation(sessionId, { toolUseId, result: decision, denyMessage: reason });
  await audit.record(/* ... */);
}
```

### Step 3: Reduce approval fatigue (build only)

Auto-allow read-only tools (`glob`/`grep`/`read`); require explicit approval only for write/bash/branch-push/PR actions. Make the default the safe one (deny/await), never auto-proceed on a risky action.

### Step 4: Audit every decision

Record who approved/denied what and when to the audit log (SP-06), so each project has a complete, reviewable trail.

---

## Reference

See [Product Vision](../../../../docs/product-vision.md) Section 8 (SP-06) and Section 10 (Lifecycle). Gate specifics: [PRD Chat](../../../../docs/features/prd-chat.md) (AP-01) and [Pipeline: Decompose](../../../../docs/features/pipeline-decompose.md).
