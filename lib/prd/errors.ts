/**
 * PRD-domain errors (PRD Chat Phases 2/3).
 *
 * Deliberately PURE — no `next/server`, no `@/lib/session`, no `@/lib/api/errors`
 * (which pulls in Auth.js), exactly like `lib/projects/errors.ts` and
 * `lib/chat/errors.ts`. That keeps the section parser, the generation seam and the
 * approval gate importable from plain Node contexts (unit tests, scripts, the
 * future Pipeline worker) while still validating their own inputs.
 *
 * `lib/api/errors.ts` maps these onto the shared JSON error envelope.
 */

/**
 * The project has no `prd` artifact yet — nothing to edit, regenerate or approve.
 * Surfaces as HTTP 404.
 */
export class PrdNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = "NOT_FOUND" as const;
  constructor(message = "This project has no PRD yet.") {
    super(message);
    this.name = "PrdNotFoundError";
  }
}

/**
 * A section-level operation addressed a top-level numbered section that the
 * current PRD does not contain (feature Open Q#3 — regeneration granularity is the
 * top-level numbered section). Surfaces as HTTP 404.
 */
export class PrdSectionNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = "NOT_FOUND" as const;
  readonly section: number;
  constructor(section: number) {
    super(`The PRD has no top-level section ${section}.`);
    this.name = "PrdSectionNotFoundError";
    this.section = section;
  }
}

/**
 * A PRD operation was given unusable input, or a generation produced nothing
 * usable (an empty document, an empty section). Surfaces as HTTP 400.
 */
export class InvalidPrdError extends Error {
  readonly status = 400 as const;
  readonly code = "BAD_REQUEST" as const;
  constructor(message = "Invalid PRD") {
    super(message);
    this.name = "InvalidPrdError";
  }
}

/**
 * THE GATE (PRD-FR-06 / AP-01). Thrown by `assertPrdApproved` when a downstream
 * stage — decompose, agent-team, build — is attempted before the user has
 * explicitly approved the CURRENT version of the PRD.
 *
 * Typed and exported so the Pipeline's entry point can enforce the checkpoint with
 * one line and surface a stable code to the UI. Surfaces as HTTP 409 (the request
 * is well-formed and authorized; the project is simply not in a state where it may
 * proceed).
 */
export class PrdNotApprovedError extends Error {
  readonly status = 409 as const;
  readonly code = "PRD_NOT_APPROVED" as const;
  constructor(
    message = "The PRD must be approved before the next stage can run.",
  ) {
    super(message);
    this.name = "PrdNotApprovedError";
  }
}
