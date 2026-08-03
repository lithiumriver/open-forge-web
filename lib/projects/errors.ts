/**
 * Project-domain errors (Projects & State).
 *
 * Deliberately PURE — no `next/server`, no `@/lib/session`, no `@/lib/api/errors`.
 * The persistence layer (repository.ts) must not depend on the HTTP error module,
 * because that module pulls in Auth.js via `@/lib/session`; keeping this split
 * lets the repository be imported from plain Node contexts (integration tests,
 * scripts, future background workers).
 *
 * `lib/api/errors.ts` maps these onto the shared JSON error envelope.
 */

/**
 * The project does not exist OR is not owned by the acting user. The two cases
 * are deliberately indistinguishable so a foreign project is never leaked
 * (Acceptance §7 #2) — both surface as HTTP 404.
 */
export class ProjectNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = "NOT_FOUND" as const;
  constructor(message = "Project not found") {
    super(message);
    this.name = "ProjectNotFoundError";
  }
}

/**
 * An artifact was addressed with an invalid `kind`/`name`/`body` (Projects &
 * State Phase 2). Lives here rather than in `lib/api/errors.ts` so the artifact
 * repository can validate its OWN inputs while staying free of the HTTP layer —
 * direct library callers (the conversational-flow and build agents, scripts,
 * tests) get the same guarantees as an HTTP request. Surfaces as HTTP 400.
 */
export class InvalidArtifactError extends Error {
  readonly status = 400 as const;
  readonly code = "BAD_REQUEST" as const;
  constructor(message = "Invalid artifact") {
    super(message);
    this.name = "InvalidArtifactError";
  }
}

/**
 * An audit entry was recorded with an unknown action, an unusable `cursor`/`limit`,
 * or `details` that failed the SP-07 guard (a secret-looking key, or an oversized
 * payload — see `lib/projects/audit.ts`). Pure, like the errors above, so the audit
 * seam can validate its own inputs while staying free of the HTTP layer: the agents
 * and background workers that record approvals get the same guarantees as an HTTP
 * request. Surfaces as HTTP 400.
 */
export class InvalidAuditError extends Error {
  readonly status = 400 as const;
  readonly code = "BAD_REQUEST" as const;
  constructor(message = "Invalid audit entry") {
    super(message);
    this.name = "InvalidAuditError";
  }
}
