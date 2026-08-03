/**
 * Pure, framework-free logic for the Pipeline stage UI (PIPE-FR-01/02, AP-01,
 * ACC-03/04). Kept OUT of the components — exactly like
 * `components/prd/prd-chat-logic.ts` and `components/projects/project-logic.ts`
 * — so the load-bearing stage-state derivation is unit-testable under the
 * existing Node/Vitest harness with NO DOM environment.
 *
 * What lives here:
 *  - **stage-state derivation** from the three lifecycle statuses
 *    (`prd_ready`, `decomposed`, `agents_ready`) plus each stage's approval
 *    facts: which stage is active, whether decompose is offered (recommended but
 *    OPTIONAL), whether the agent-team stage is reachable NOW (skip-decompose),
 *    and the locked/approved/stale mapping per stage.
 *  - **approval facts → panel UI state** (empty / locked / stale / approved),
 *    the decompose/agent-team analogue of `approvalView`.
 *  - **accessible announcements** for streaming + status transitions.
 *
 * Everything the persistence layer would pull in is `import type` only, so
 * nothing `server-only` is ever bundled into the client.
 */

import type { ProjectStatus } from "@/lib/projects/state-machine";
import type { StreamPhase } from "@/components/prd/prd-chat-logic";

/* --- stage identity ----------------------------------------------------- */

/** The pipeline stage this UI drives. */
export type StageId = "decompose";

/** Human copy for each stage — the noun the panels weave into their text. */
export interface StageCopy {
  /** Sentence-case noun, e.g. "decomposition". */
  readonly noun: string;
  /** Title-case noun, e.g. "Decomposition". */
  readonly Noun: string;
  /** The verb on the generate control, e.g. "Generate decomposition". */
  readonly generateLabel: string;
  /** The verb on the regenerate control (artifacts already exist). */
  readonly regenerateLabel: string;
}

export const STAGE_COPY: Record<StageId, StageCopy> = {
  decompose: {
    noun: "decomposition",
    Noun: "Decomposition",
    generateLabel: "Generate decomposition",
    regenerateLabel: "Regenerate decomposition",
  },
};

/* --- per-stage approval facts → UI state -------------------------------- */

/**
 * The client-safe approval facts for one stage, projected from the server's
 * `DecomposeApprovalState`. Approval there is
 * SIGNATURE-strict (the approved audit must name the CURRENT artifact versions),
 * so `approved` already folds "the current set is approved"; `everApproved`
 * records whether ANY prior approval exists, which distinguishes a never-approved
 * stage (locked) from one edited/regenerated since approval (stale).
 */
export interface StageApprovalFacts {
  /** Whether the stage has generated artifacts to approve at all. */
  readonly hasArtifacts: boolean;
  /** True only when the CURRENT artifacts are approved (server-computed). */
  readonly approved: boolean;
  /** True when an `artifact_approved` audit exists for this stage (any version). */
  readonly everApproved: boolean;
}

/** The four distinct approval situations a stage panel renders. */
export type StageApprovalUiState = "empty" | "locked" | "stale" | "approved";

/** Everything a stage approval panel needs, derived from the raw facts. */
export interface StageApprovalView {
  readonly state: StageApprovalUiState;
  /** Short TEXT tag — state is never conveyed by color alone (ACC-04). */
  readonly tag: string;
  /** Panel heading (TEXT). */
  readonly heading: string;
  /** A sentence explaining the state and what to do next. */
  readonly detail: string;
  /** Whether the Approve button is offered. */
  readonly canApprove: boolean;
  /** Whether this stage's current artifacts are approved. */
  readonly approved: boolean;
}

/**
 * Map a stage's approval facts to its panel UI state, mirroring the PRD gate's
 * `approvalView`:
 *  - `empty`    — nothing generated yet (cannot approve).
 *  - `approved` — the current artifacts are approved.
 *  - `stale`    — approved once, but regenerated/edited since — re-approve.
 *  - `locked`   — has artifacts, never approved — first approval needed.
 */
export function stageApprovalView(
  stage: StageId,
  facts: StageApprovalFacts,
): StageApprovalView {
  const { noun } = STAGE_COPY[stage];

  if (!facts.hasArtifacts) {
    return {
      state: "empty",
      tag: "Not generated",
      heading: `No ${noun} generated yet`,
      detail: `Generate the ${noun}, then approve it to record the checkpoint.`,
      canApprove: false,
      approved: false,
    };
  }

  if (facts.approved) {
    return {
      state: "approved",
      tag: "Approved",
      heading: `${STAGE_COPY[stage].Noun} approved`,
      detail: `The current ${noun} is approved.`,
      canApprove: false,
      approved: true,
    };
  }

  if (facts.everApproved) {
    return {
      state: "stale",
      tag: "Action required",
      heading: "Edited since approval — re-approve to continue",
      detail: `The ${noun} changed since it was approved. Approve it again to record the checkpoint.`,
      canApprove: true,
      approved: false,
    };
  }

  return {
    state: "locked",
    tag: "Action required",
    heading: "Approval required",
    detail: `Review the ${noun}, then approve it to record the checkpoint.`,
    canApprove: true,
    approved: false,
  };
}

/* --- whole-pipeline stage derivation ------------------------------------ */

/** The inputs the pipeline view is derived from — all client-safe. */
export interface PipelineInputs {
  readonly status: ProjectStatus;
  /** Whether the CURRENT PRD is approved — the entry gate for the decompose stage. */
  readonly prdApproved: boolean;
  readonly decompose: StageApprovalFacts;
}

/** The progress of one stage within the pipeline. */
export type PipelineStageStatus = "locked" | "active" | "done";

/** Which step the workspace should point the user at next. */
export type ActiveStage = "prd" | "decompose" | "complete";

/** The derived, render-ready view of the whole pipeline. */
export interface PipelineView {
  /** The entry gate: the decompose stage stays locked until this is true. */
  readonly prdApproved: boolean;
  readonly decomposeStatus: PipelineStageStatus;
  /** Decompose is OFFERED (recommended, especially for large PRDs) but OPTIONAL. */
  readonly decomposeOffered: boolean;
  /** The step to focus (drives the "active stage" marker). */
  readonly activeStage: ActiveStage;
  /** One sentence describing exactly where the pipeline stands (TEXT, ACC-04). */
  readonly summary: string;
  /** Reason a locked stage is locked, surfaced as TEXT. */
  readonly lockedReason: string;
}

/**
 * Derive the whole pipeline's render state from the PRD gate and the decompose
 * stage's approval facts.
 *
 * The invariant the task hinges on:
 *  - **Decompose is optional**: it is OFFERED whenever the PRD is approved and the
 *    decomposition is not yet approved, but never REQUIRED. Decompose is the
 *    pipeline's TERMINAL stage.
 */
export function pipelineView(inputs: PipelineInputs): PipelineView {
  const { prdApproved, decompose } = inputs;

  const lockedReason = "Approve the PRD above to unlock the pipeline.";

  if (!prdApproved) {
    return {
      prdApproved: false,
      decomposeStatus: "locked",
      decomposeOffered: false,
      activeStage: "prd",
      summary:
        "Approve the PRD to unlock the pipeline. You can then decompose it (recommended for large PRDs).",
      lockedReason,
    };
  }

  const decomposeStatus: PipelineStageStatus = decompose.approved
    ? "done"
    : "active";

  const activeStage: ActiveStage = decompose.approved
    ? "complete"
    : "decompose";

  const decomposeOffered = !decompose.approved;

  const summary = decompose.approved
    ? "The decomposition is approved."
    : "The PRD is approved. Decompose it (recommended for large PRDs) — this step is optional.";

  return {
    prdApproved: true,
    decomposeStatus,
    decomposeOffered,
    activeStage,
    summary,
    lockedReason,
  };
}

/* --- accessible announcements (ACC-03) ---------------------------------- */

/** Screen-reader announcement for a stage generation stream's phase change. */
export function stageStreamAnnouncement(
  stage: StageId,
  phase: StreamPhase,
): string {
  const { noun } = STAGE_COPY[stage];
  switch (phase) {
    case "streaming":
      return `The ${noun} is being generated…`;
    case "done":
      return `The ${noun} generation is complete.`;
    case "error":
      return `The ${noun} generation failed.`;
  }
}

/** Screen-reader announcement when a stage's approval state transitions. */
export function stageApprovalAnnouncement(
  stage: StageId,
  state: StageApprovalUiState,
): string {
  const { noun } = STAGE_COPY[stage];
  switch (state) {
    case "approved":
      return `The ${noun} is approved.`;
    case "stale":
      return `The ${noun} changed since approval. Re-approve it to continue.`;
    case "locked":
      return `The ${noun} is not approved yet.`;
    case "empty":
      return `There is no ${noun} to approve yet.`;
  }
}
