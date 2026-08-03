/**
 * Project lifecycle state machine (Projects & State, PROJ-FR-02).
 *
 * This module is the SINGLE SOURCE OF TRUTH for legal project status changes.
 * It is pure (no I/O, no `server-only`) so it can be unit-tested directly and
 * imported by both the persistence layer (lib/projects/repository.ts) and the
 * generic API error handler (lib/api/errors.ts).
 *
 * The reachable flow (agent-team + Orchestrated Build scope removed):
 *
 *   draft → prd_ready → (decomposed)
 *
 * Notes on the map below:
 *   - `decomposed` is OPTIONAL and TERMINAL: `prd_ready` may go to `decomposed`
 *     (recommended for large PRDs) or stay at `prd_ready` (skip decompose). The
 *     two reachable terminal deliverable states are `prd_ready` and `decomposed`.
 *   - Legal back-edges support revision/regeneration:
 *       • prd_ready ↔ draft, decomposed → prd_ready  (revise earlier artifacts)
 *   - `agents_ready`, `building`, `build_paused`, `pr_open`, `complete` are
 *     RESERVED/UNREACHABLE — the Prisma enum values are kept (no DB migration) but
 *     no transition leads into them.
 *   - Errors are NOT a state: they are a non-terminal `errorMessage` overlay on
 *     the current status with retry. Retrying just re-attempts the same transition
 *     once the error is cleared.
 */

/** The eight project lifecycle states, in canonical forward order. */
export const PROJECT_STATUSES = [
  "draft",
  "prd_ready",
  "decomposed",
  "agents_ready",
  "building",
  "build_paused",
  "pr_open",
  "complete",
] as const;

export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** True when `value` is one of the eight known lifecycle states. */
export function isProjectStatus(value: unknown): value is ProjectStatus {
  return (
    typeof value === "string" &&
    (PROJECT_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Adjacency map of legal transitions: `TRANSITIONS[from]` is the exhaustive set
 * of states reachable from `from` in a single step. This is the authoritative
 * definition; `canTransition`/`assertTransition` read from it.
 */
export const TRANSITIONS: Readonly<
  Record<ProjectStatus, readonly ProjectStatus[]>
> = {
  draft: ["prd_ready"],
  // Decompose (optional, terminal), or revise the PRD back to draft.
  prd_ready: ["decomposed", "draft"],
  // Revise the PRD again. `decomposed` is a terminal deliverable state.
  decomposed: ["prd_ready"],
  // `agents_ready` and everything past it are RESERVED/UNREACHABLE: the agent-team
  // + Orchestrated Build (v1.1) scope was removed, so nothing transitions INTO these
  // states. The Prisma enum values are kept (no DB migration) but have no edges.
  agents_ready: [],
  building: [],
  build_paused: [],
  pr_open: [],
  complete: [],
};

/**
 * Thrown by {@link assertTransition} on an illegal status change. Carries an
 * HTTP-friendly status/code so route handlers can surface it via the shared
 * error handler (lib/api/errors.ts) as a typed 400.
 */
export class IllegalTransitionError extends Error {
  readonly status = 400 as const;
  readonly code = "ILLEGAL_TRANSITION" as const;
  readonly from: ProjectStatus;
  readonly to: ProjectStatus;
  constructor(from: ProjectStatus, to: ProjectStatus) {
    super(`Illegal project status transition: ${from} → ${to}`);
    this.name = "IllegalTransitionError";
    this.from = from;
    this.to = to;
  }
}

/**
 * Pure predicate: is moving from `from` to `to` a legal single-step transition?
 * A no-op (`from === to`) is NOT a transition and returns `false`.
 */
export function canTransition(from: ProjectStatus, to: ProjectStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Assert that `from → to` is legal, throwing {@link IllegalTransitionError}
 * otherwise. Use this to guard every status write.
 */
export function assertTransition(from: ProjectStatus, to: ProjectStatus): void {
  if (!canTransition(from, to)) {
    throw new IllegalTransitionError(from, to);
  }
}
