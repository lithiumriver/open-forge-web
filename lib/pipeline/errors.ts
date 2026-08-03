/**
 * Pipeline-domain errors (Pipeline Phase 1 — Decompose, PIPE-FR-01).
 *
 * Deliberately PURE — no `next/server`, no `@/lib/session`, no `@/lib/api/errors`
 * (which pulls in Auth.js), exactly like `lib/prd/errors.ts`. That keeps the
 * decomposition parser, the generation seam and the approval gate importable from
 * plain Node contexts (unit tests, scripts) while still validating their own inputs.
 *
 * `lib/api/errors.ts` maps these onto the shared JSON error envelope.
 */

/**
 * A decomposition operation was given unusable input, or a generation produced
 * output the parser could not split into a product vision + at least one feature
 * document (PIPE-FR-01). Surfaces as HTTP 400 — the model's Markdown did not match
 * the `forge-decompose-prd` Output Format closely enough to persist safely, so
 * NOTHING is written rather than persisting garbage.
 */
export class InvalidDecompositionError extends Error {
  readonly status = 400 as const;
  readonly code = "INVALID_DECOMPOSITION" as const;
  constructor(message = "The generated decomposition could not be parsed.") {
    super(message);
    this.name = "InvalidDecompositionError";
  }
}

/**
 * The project has no decomposition yet — no `vision` artifact and/or no `feature`
 * artifacts — so there is nothing to approve or return. Surfaces as HTTP 404.
 */
export class DecompositionNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = "NOT_FOUND" as const;
  constructor(message = "This project has no decomposition yet.") {
    super(message);
    this.name = "DecompositionNotFoundError";
  }
}

/**
 * THE (OPTIONAL) GATE for the agent-team stage. Thrown by
 * `assertDecomposeApproved` when a downstream stage that has CHOSEN to require a
 * decomposition is attempted before the user has approved the CURRENT decomposition.
 *
 * Decomposition is OPTIONAL (feature Open Q#1): the agent-team stage is NOT obliged
 * to call this guard, and `prd_ready -> agents_ready` remains legal without it. It is
 * provided so a stage that DOES depend on the decomposition can enforce the checkpoint
 * with one line and surface a stable code. Surfaces as HTTP 409.
 */
export class DecomposeNotApprovedError extends Error {
  readonly status = 409 as const;
  readonly code = "DECOMPOSE_NOT_APPROVED" as const;
  constructor(
    message = "The decomposition must be approved before it can be used.",
  ) {
    super(message);
    this.name = "DecomposeNotApprovedError";
  }
}
