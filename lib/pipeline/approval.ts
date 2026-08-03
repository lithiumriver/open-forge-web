import "server-only";

import { prisma } from "@/lib/db";
import {
  getCurrentArtifact,
  listArtifacts,
  type Artifact,
} from "@/lib/projects/artifacts";
import { recordAudit } from "@/lib/projects/audit";
import { assertOwnedProject } from "@/lib/projects/ownership";
import type { Project } from "@/lib/projects/repository";
import {
  assertTransition,
  type ProjectStatus,
} from "@/lib/projects/state-machine";

import {
  DecompositionNotFoundError,
  DecomposeNotApprovedError,
} from "./errors";

/**
 * THE DECOMPOSE APPROVAL CHECKPOINT (PIPE-FR-01 / AP-01) — the same
 * `implement-approval-checkpoint` pattern as `lib/prd/approval.ts`, applied to the
 * decomposition's output (the product vision + feature documents).
 *
 * ## Transactional: the approval, its audit row and the state change cannot diverge
 *
 * {@link approveDecomposition} does all three inside ONE `prisma.$transaction`:
 *
 *   `projects.status = decomposed`  +  `status_changed` audit  +  `artifact_approved` audit
 *
 * It composes the persistence layer's own primitives — `assertTransition` (the state
 * machine is the single source of truth for legal transitions) and `recordAudit(…, tx)`
 * — exactly as `approvePrd` does, and for the same reason does NOT call `updateProject`
 * (which would open a nested, separately-committing transaction).
 *
 * ## Decomposition is OPTIONAL (feature Open Q#1)
 *
 * The `prd_ready -> decomposed` transition is LEGAL but not MANDATORY: `prd_ready` can
 * still go straight to `agents_ready`. {@link assertDecomposeApproved} exists so a
 * stage that CHOOSES to require a decomposition can lock on it, but the agent-team
 * stage is not obliged to call it — decompose remains a skippable step.
 *
 * ## What "approved" means (mirrors the PRD gate)
 *
 * A decomposition is approved only when BOTH hold:
 *   1. the project has advanced past `prd_ready` (the state machine moved), and
 *   2. the latest `artifact_approved` (kind `decompose`) names the CURRENT set of
 *      vision + feature versions.
 *
 * (2) makes editing after approval safe: regenerating the decomposition or editing any
 * doc creates a new version, the signature no longer matches, and the decomposition
 * falls back to unapproved until the user approves again.
 */

/** A vision/feature version, as recorded on an approval and read from the artifacts. */
interface ArtifactRef {
  readonly name: string;
  readonly version: number;
}

/** The approval state of a project's decomposition — for the UI and the guard. */
export interface DecomposeApprovalState {
  readonly status: ProjectStatus;
  /** The current product-vision version, or `null` when none has been generated. */
  readonly visionVersion: number | null;
  /** The current feature artifacts (name + version), in name order. */
  readonly features: readonly ArtifactRef[];
  /** When it was approved (server clock, from the audit row). */
  readonly approvedAt: Date | null;
  /** WHO approved it (the actor recorded on the audit row). */
  readonly approvedBy: string | null;
  /** True only when the CURRENT decomposition is approved and the project advanced. */
  readonly approved: boolean;
}

/**
 * A stable signature of a decomposition's versions: `product-vision@2|auth@1|search@3`.
 * `null` when there is no vision (nothing to approve). Feature refs are sorted so the
 * signature is order-independent.
 */
function signatureOf(
  visionVersion: number | null,
  features: readonly ArtifactRef[],
): string | null {
  if (visionVersion === null) {
    return null;
  }
  const parts = [
    `product-vision@${visionVersion}`,
    ...features
      .map((f) => `${f.name}@${f.version}`)
      .sort((a, b) => a.localeCompare(b)),
  ];
  return parts.join("|");
}

/** The current feature artifacts of a project, as `{ name, version }` in name order. */
async function currentFeatures(
  userId: string,
  projectId: string,
): Promise<ArtifactRef[]> {
  const artifacts = await listArtifacts(userId, projectId);
  return artifacts
    .filter((a) => a.kind === "feature")
    .map((a) => ({ name: a.name, version: a.version }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The latest `artifact_approved` audit entry for this project's decomposition. */
async function latestDecomposeApproval(projectId: string) {
  return prisma.audit.findFirst({
    where: {
      projectId,
      action: "artifact_approved",
      details: { path: ["kind"], equals: "decompose" },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
}

/** The signature recorded on an approval's `details` payload, if well-formed. */
function approvedSignatureOf(details: unknown): string | null {
  if (typeof details !== "object" || details === null) {
    return null;
  }
  const sig = (details as { signature?: unknown }).signature;
  return typeof sig === "string" ? sig : null;
}

/** True for the pre-decompose statuses (a decomposition can exist but not be "approved"). */
function isPreDecompose(status: ProjectStatus): boolean {
  return status === "draft" || status === "prd_ready";
}

/**
 * The project's decomposition approval state (owner-scoped) — the read side of the
 * gate, so the UI can render the vision + features and their approval status.
 *
 * @throws ProjectNotFoundError (404) when the project is missing or not owned.
 */
export async function getDecomposeApproval(
  userId: string,
  projectId: string,
): Promise<DecomposeApprovalState> {
  const project = await assertOwnedProject(userId, projectId);
  const [vision, features, approval] = await Promise.all([
    getCurrentArtifact(userId, projectId, "vision", "product-vision"),
    currentFeatures(userId, projectId),
    latestDecomposeApproval(projectId),
  ]);

  const visionVersion = vision?.version ?? null;
  const currentSignature = signatureOf(visionVersion, features);
  const approvedSignature = approval
    ? approvedSignatureOf(approval.details)
    : null;

  return {
    status: project.status,
    visionVersion,
    features,
    approvedAt: approval?.createdAt ?? null,
    approvedBy: approval?.userId ?? null,
    approved:
      !isPreDecompose(project.status) &&
      currentSignature !== null &&
      approvedSignature === currentSignature,
  };
}

/** The current vision + features of a project's decomposition (the GET payload). */
export interface DecompositionView {
  readonly vision: Artifact | null;
  readonly features: readonly Artifact[];
  readonly approval: DecomposeApprovalState;
}

/**
 * The full current decomposition (vision + feature artifacts) plus its approval state
 * — everything the UI/tests need in one owner-scoped read.
 *
 * @throws ProjectNotFoundError (404) when the project is missing or not owned.
 */
export async function getDecomposition(
  userId: string,
  projectId: string,
): Promise<DecompositionView> {
  const [vision, all, approval] = await Promise.all([
    getCurrentArtifact(userId, projectId, "vision", "product-vision"),
    listArtifacts(userId, projectId),
    getDecomposeApproval(userId, projectId),
  ]);

  return {
    vision,
    features: all
      .filter((a) => a.kind === "feature")
      .sort((a, b) => a.name.localeCompare(b.name)),
    approval,
  };
}

/** What an approval produced. */
export interface DecomposeApprovalResult {
  readonly project: Project;
  readonly approval: DecomposeApprovalState;
}

/**
 * APPROVE the project's current decomposition (PIPE-FR-01 / AP-01). Explicit and
 * user-initiated; never called implicitly.
 *
 * One transaction:
 *  1. `prd_ready -> decomposed` through the state machine (only when still in
 *     `prd_ready` — re-approving a regenerated decomposition on an already-advanced
 *     project audits the approval without a redundant transition);
 *  2. its `status_changed` audit entry;
 *  3. the `artifact_approved` entry: actor + action + timestamp + a payload that names
 *     the exact vision + feature versions approved (`{ kind: "decompose", … }`).
 *
 * @throws ProjectNotFoundError (404) — missing or not owned (a non-owner cannot approve).
 * @throws DecompositionNotFoundError (404) — there is no decomposition to approve.
 * @throws IllegalTransitionError (400) — the project cannot legally reach `decomposed`.
 */
export async function approveDecomposition(
  userId: string,
  projectId: string,
): Promise<DecomposeApprovalResult> {
  const project = await assertOwnedProject(userId, projectId);
  const vision = await getCurrentArtifact(
    userId,
    projectId,
    "vision",
    "product-vision",
  );
  const features = await currentFeatures(userId, projectId);
  if (!vision || features.length === 0) {
    throw new DecompositionNotFoundError(
      "Generate a decomposition (a product vision + at least one feature) before approving it.",
    );
  }

  const signature = signatureOf(vision.version, features)!;

  // `prd_ready` is the only status the approval advances FROM; a project already past
  // it (e.g. re-approving a regenerated decomposition) stays put and just records the
  // new approval.
  const advancing = project.status === "prd_ready";
  if (advancing) {
    assertTransition(project.status, "decomposed");
  }

  const approved = await prisma.$transaction(async (tx) => {
    let updated = project;

    if (advancing) {
      updated = await tx.project.update({
        where: { id: projectId },
        data: { status: "decomposed", errorMessage: null },
      });
      await recordAudit(
        {
          projectId,
          userId,
          action: "status_changed",
          details: { from: project.status, to: "decomposed" },
        },
        tx,
      );
    }

    const entry = await recordAudit(
      {
        projectId,
        userId,
        action: "artifact_approved",
        details: {
          kind: "decompose",
          signature,
          vision: { name: vision.name, version: vision.version },
          features: features.map((f) => ({ name: f.name, version: f.version })),
        },
      },
      tx,
    );

    return { project: updated, entry };
  });

  return {
    project: approved.project,
    approval: {
      status: approved.project.status,
      visionVersion: vision.version,
      features,
      approvedAt: approved.entry.createdAt,
      approvedBy: approved.entry.userId,
      approved: true,
    },
  };
}

/**
 * THE (OPTIONAL) GUARD a decomposition-dependent stage may call.
 *
 * Decomposition is OPTIONAL (Open Q#1), so this is NOT wired into the agent-team stage
 * — `prd_ready -> agents_ready` stays legal without it. It is provided for a stage that
 * DOES require the decomposition, mirroring `assertPrdApproved`: it throws
 * {@link DecomposeNotApprovedError} (409) unless the user has approved the CURRENT
 * decomposition.
 *
 * @throws ProjectNotFoundError (404) when the project is missing or not owned.
 * @throws DecomposeNotApprovedError (409) when the current decomposition is not approved.
 */
export async function assertDecomposeApproved(
  userId: string,
  projectId: string,
): Promise<DecomposeApprovalState> {
  const state = await getDecomposeApproval(userId, projectId);

  if (state.visionVersion === null) {
    throw new DecomposeNotApprovedError(
      "This project has no decomposition yet. Generate and approve one before continuing.",
    );
  }
  if (!state.approved) {
    throw new DecomposeNotApprovedError(
      "The decomposition has changed since it was approved. Approve it again to continue.",
    );
  }

  return state;
}
