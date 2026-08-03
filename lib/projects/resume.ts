import "server-only";

import { type Artifact, assertOwnedProject, listArtifacts } from "./artifacts";
import type { Project } from "./repository";
import { TRANSITIONS, type ProjectStatus } from "./state-machine";

/**
 * Resume — load a project into its LAST CHECKPOINT (PROJ-FR-02, PROJ-US-01,
 * Acceptance §7 #2).
 *
 * "Checkpoint" here is everything the app needs to put a user back exactly where
 * they left off, in one round trip, with no client-side reconstruction:
 *
 *   - `project`  — the project row itself (title, timestamps, owner).
 *   - `status`   — its position in the lifecycle state machine. This IS the
 *                  checkpoint: the persisted status is what the project was last
 *                  advanced to, so reloading in a NEW SESSION (or on another
 *                  machine) lands on the same step every time.
 *   - `errorMessage` — the non-terminal error overlay, if a step failed (Vision
 *                  §10). Resume must surface it so the user can retry.
 *   - `artifacts` — the CURRENT version of every artifact generated so far (the
 *                  PRD, vision, feature docs, agents), so the workspace can
 *                  re-render the work product, not just the step number. Prior
 *                  versions stay recoverable via `getArtifactHistory`.
 *   - `nextStatuses` — the legal transitions out of `status`, read from the
 *                  state machine (the single source of truth). The UI resume
 *                  affordance offers exactly these and nothing else.
 *
 * Scoped to the acting user: `assertOwnedProject` resolves the project with a
 * `userId` predicate, so resuming a project you do not own throws
 * `ProjectNotFoundError` -> 404, never a leak.
 */

/** Everything needed to restore a project's workspace where the user left it. */
export interface ProjectCheckpoint {
  readonly project: Project;
  readonly status: ProjectStatus;
  readonly errorMessage: string | null;
  /** Current version of each artifact — NOT the full version history. */
  readonly artifacts: Artifact[];
  /** Legal next lifecycle steps from `status` (empty at terminal `complete`). */
  readonly nextStatuses: readonly ProjectStatus[];
}

/**
 * Load a project's last checkpoint. Throws `ProjectNotFoundError` if the project
 * is missing or not owned by `userId`.
 *
 * Argument order matches the rest of the repository (`userId` first).
 */
export async function resumeProject(
  userId: string,
  projectId: string,
): Promise<ProjectCheckpoint> {
  // Ownership gate. Also gives us the project row, so we do not re-read it.
  const project = await assertOwnedProject(userId, projectId);
  // Re-checks ownership (cheap, indexed) and returns only `isCurrent` rows.
  const artifacts = await listArtifacts(userId, projectId);

  const status = project.status;
  return {
    project,
    status,
    errorMessage: project.errorMessage,
    artifacts,
    nextStatuses: TRANSITIONS[status],
  };
}
