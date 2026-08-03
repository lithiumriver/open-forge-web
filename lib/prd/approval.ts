import "server-only";

import { prisma } from "@/lib/db";
import { getCurrentArtifact, type Artifact } from "@/lib/projects/artifacts";
import { recordAudit } from "@/lib/projects/audit";
import { assertOwnedProject } from "@/lib/projects/ownership";
import type { Project } from "@/lib/projects/repository";
import {
  assertTransition,
  type ProjectStatus,
} from "@/lib/projects/state-machine";

import { PrdNotApprovedError, PrdNotFoundError } from "./errors";

/**
 * THE PRD APPROVAL CHECKPOINT (PRD-FR-06 / AP-01) — the `implement-approval-checkpoint`
 * skill, applied.
 *
 * Step 1 (gate type): an ARTIFACT approval. The project must not advance past `draft`
 *   until the user explicitly approves the generated PRD.
 * Step 2 (block until decision): approval is affirmative and user-initiated
 *   ({@link approvePrd} is only ever called from `POST /api/projects/:id/prd/approve`).
 *   Nothing auto-approves; there is no default.
 * Step 4 (audit every decision): the approval writes `artifact_approved` with the
 *   ACTOR, the action, the server-clock timestamp and the exact artifact VERSION.
 *
 * ## Transactional: the approval, its audit row and the state change cannot diverge
 *
 * {@link approvePrd} does all three inside ONE `prisma.$transaction`:
 *
 *   `projects.status = prd_ready`  +  `status_changed` audit  +  `artifact_approved` audit
 *
 * It composes the persistence layer's own primitives rather than reimplementing them —
 * `assertTransition` (the state machine is the single source of truth for legal
 * transitions) and `recordAudit(…, tx)` (the one place an audit row is written). It
 * does NOT call `updateProject`, for one reason only: that function opens its own
 * transaction, and a nested `prisma.$transaction` would commit separately — precisely
 * the divergence this gate must not permit.
 *
 * ## THE LOCK: what "the pipeline cannot run until the PRD is approved" means
 *
 * The Pipeline (decompose / agent-team) does not exist yet. {@link assertPrdApproved}
 * IS its lock, and it is enforceable TODAY:
 *
 * ```ts
 * // The FIRST line of the decompose / agent-team entry point:
 * await assertPrdApproved(user.id, projectId); // throws PrdNotApprovedError (409)
 * ```
 *
 * A project is approved only when BOTH hold:
 *   1. it has left `draft` (the state machine advanced), and
 *   2. the LATEST `artifact_approved` entry names the CURRENT `prd` version.
 *
 * (2) is what makes editing after approval safe: a saved edit or a regenerated section
 * creates version N+1, which no one has approved, so the project falls back to
 * unapproved and the pipeline re-locks until the user approves again. An approval is a
 * decision about a specific document, not a permanent flag on the project.
 */

/** The approval state of a project's PRD — everything the UI and the guard need. */
export interface PrdApprovalState {
  readonly status: ProjectStatus;
  /** The current PRD version, or `null` when none has been generated. */
  readonly currentVersion: number | null;
  /** The version named by the latest approval, or `null` if never approved. */
  readonly approvedVersion: number | null;
  /** When it was approved (server clock, from the audit row). */
  readonly approvedAt: Date | null;
  /** WHO approved it (the actor recorded on the audit row). */
  readonly approvedBy: string | null;
  /** True only when the CURRENT version is approved and the project has advanced. */
  readonly approved: boolean;
}

/** The latest `artifact_approved` audit entry for this project's PRD, if any. */
async function latestPrdApproval(projectId: string) {
  return prisma.audit.findFirst({
    where: {
      projectId,
      action: "artifact_approved",
      details: { path: ["kind"], equals: "prd" },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
}

/** The `version` recorded on an approval's `details` payload, if well-formed. */
function approvedVersionOf(details: unknown): number | null {
  if (typeof details !== "object" || details === null) {
    return null;
  }
  const version = (details as { version?: unknown }).version;
  return typeof version === "number" ? version : null;
}

/**
 * The project's PRD approval state (owner-scoped) — the read side of the gate, so the
 * UI can render "Approve PRD to continue" and tests can prove "locked until approved"
 * (feature §6 scenario #4).
 *
 * @throws ProjectNotFoundError (404) when the project is missing or not owned.
 */
export async function getPrdApproval(
  userId: string,
  projectId: string,
): Promise<PrdApprovalState> {
  const project = await assertOwnedProject(userId, projectId);
  const [artifact, approval] = await Promise.all([
    getCurrentArtifact(userId, projectId, "prd", "prd"),
    latestPrdApproval(projectId),
  ]);

  const currentVersion = artifact?.version ?? null;
  const approvedVersion = approval ? approvedVersionOf(approval.details) : null;

  return {
    status: project.status,
    currentVersion,
    approvedVersion,
    approvedAt: approval?.createdAt ?? null,
    approvedBy: approval?.userId ?? null,
    approved:
      project.status !== "draft" &&
      currentVersion !== null &&
      approvedVersion === currentVersion,
  };
}

/** What an approval produced. */
export interface PrdApprovalResult {
  readonly project: Project;
  /** The exact artifact version that was approved. */
  readonly artifact: Artifact;
  readonly approval: PrdApprovalState;
}

/**
 * APPROVE the project's current PRD (PRD-FR-06). Explicit and user-initiated; never
 * called implicitly.
 *
 * One transaction:
 *  1. `draft → prd_ready` through the state machine (only when still in `draft` —
 *     re-approving a NEWER version of an already-advanced project audits the approval
 *     without a redundant transition);
 *  2. its `status_changed` audit entry;
 *  3. the `artifact_approved` entry: actor + action + timestamp + `{kind, name, version}`.
 *
 * @throws ProjectNotFoundError (404) — missing or not owned (a non-owner cannot approve).
 * @throws PrdNotFoundError (404) — there is no PRD to approve.
 * @throws IllegalTransitionError (400) — the project cannot legally reach `prd_ready`.
 */
export async function approvePrd(
  userId: string,
  projectId: string,
): Promise<PrdApprovalResult> {
  const project = await assertOwnedProject(userId, projectId);
  const artifact = await getCurrentArtifact(userId, projectId, "prd", "prd");
  if (!artifact) {
    throw new PrdNotFoundError("Generate a PRD before approving it.");
  }

  // `draft` is the only status the approval advances FROM; a project that has already
  // moved on (e.g. the user edited an approved PRD and is re-approving version N+1)
  // stays where it is and just records the new approval.
  const advancing = project.status === "draft";
  if (advancing) {
    // The state machine is the single source of truth — assert BEFORE the transaction
    // so an illegal transition writes nothing at all.
    assertTransition(project.status, "prd_ready");
  }

  const approved = await prisma.$transaction(async (tx) => {
    let updated = project;

    if (advancing) {
      updated = await tx.project.update({
        where: { id: projectId },
        data: { status: "prd_ready", errorMessage: null },
      });
      await recordAudit(
        {
          projectId,
          userId,
          action: "status_changed",
          details: { from: project.status, to: "prd_ready" },
        },
        tx,
      );
    }

    // WHO approved WHAT, and WHEN (`createdAt` is the DB/server clock).
    const entry = await recordAudit(
      {
        projectId,
        userId,
        action: "artifact_approved",
        details: {
          kind: "prd",
          name: artifact.name,
          version: artifact.version,
        },
      },
      tx,
    );

    return { project: updated, entry };
  });

  return {
    project: approved.project,
    artifact,
    approval: {
      status: approved.project.status,
      currentVersion: artifact.version,
      approvedVersion: artifact.version,
      approvedAt: approved.entry.createdAt,
      approvedBy: approved.entry.userId,
      approved: true,
    },
  };
}

/**
 * THE GUARD THE PIPELINE MUST CALL (AP-01).
 *
 * The decompose stage, the agent-team stage and the orchestrated build MUST call this
 * as the first line of their entry point. It throws {@link PrdNotApprovedError} (409,
 * code `PRD_NOT_APPROVED`) unless the user has explicitly approved the CURRENT version
 * of this project's PRD — so a stage cannot run on an unapproved or since-edited
 * document, and the "pipeline locked until approved" property is enforced in the
 * library rather than trusted to the UI.
 *
 * @throws ProjectNotFoundError (404) when the project is missing or not owned.
 * @throws PrdNotApprovedError (409) when the current PRD is not approved.
 */
export async function assertPrdApproved(
  userId: string,
  projectId: string,
): Promise<PrdApprovalState> {
  const state = await getPrdApproval(userId, projectId);

  if (state.currentVersion === null) {
    throw new PrdNotApprovedError(
      "This project has no PRD yet. Generate and approve one before continuing.",
    );
  }
  if (!state.approved) {
    throw new PrdNotApprovedError(
      state.approvedVersion === null
        ? "The PRD must be approved before the next stage can run."
        : `The PRD has changed since it was approved (approved v${state.approvedVersion}, current v${state.currentVersion}). Approve it again to continue.`,
    );
  }

  return state;
}
