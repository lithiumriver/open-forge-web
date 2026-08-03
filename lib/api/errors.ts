import "server-only";

import { NextResponse } from "next/server";

import { InvalidChatTurnError } from "@/lib/chat/errors";
import { UsageLimitExceededError } from "@/lib/limits";
import {
  DecomposeNotApprovedError,
  DecompositionNotFoundError,
  InvalidDecompositionError,
} from "@/lib/pipeline/errors";
import {
  InvalidPrdError,
  PrdNotApprovedError,
  PrdNotFoundError,
  PrdSectionNotFoundError,
} from "@/lib/prd/errors";
import {
  InvalidArtifactError,
  InvalidAuditError,
  ProjectNotFoundError,
} from "@/lib/projects/errors";
import { IllegalTransitionError } from "@/lib/projects/state-machine";
import { ForbiddenError, UnauthorizedError } from "@/lib/session";

/**
 * Shared typed JSON error handling for route handlers (NF-05 style).
 *
 * Route handlers do their work in a `try` and hand any thrown error to
 * {@link handleApiError}, which maps the known typed errors to a stable
 * `{ error: { message, code } }` JSON body with the right status and never leaks
 * internal details for unexpected failures.
 */

/** Stable JSON error envelope returned by every admin endpoint. */
export interface ApiErrorBody {
  readonly error: {
    readonly message: string;
    readonly code: string;
  };
}

/** Thrown for malformed/invalid request input (maps to HTTP 400). */
export class BadRequestError extends Error {
  readonly status = 400 as const;
  readonly code = "BAD_REQUEST" as const;
  constructor(message = "Invalid request") {
    super(message);
    this.name = "BadRequestError";
  }
}

/** Thrown when a targeted resource does not exist (maps to HTTP 404). */
export class NotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = "NOT_FOUND" as const;
  constructor(message = "Resource not found") {
    super(message);
    this.name = "NotFoundError";
  }
}

/** Build a typed JSON error response with the given status/code. */
export function errorResponse(
  status: number,
  message: string,
  code: string,
): NextResponse<ApiErrorBody> {
  return NextResponse.json({ error: { message, code } }, { status });
}

/** True for Prisma's "record not found" update/delete error (`P2025`). */
function isPrismaRecordNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2025"
  );
}

/**
 * Translate a thrown error into a typed JSON response. Known typed errors map to
 * their status; everything else is a 500 with a generic message (no internals
 * leaked).
 */
export function handleApiError(err: unknown): NextResponse<ApiErrorBody> {
  if (err instanceof UnauthorizedError) {
    return errorResponse(err.status, err.message, "UNAUTHORIZED");
  }
  if (err instanceof ForbiddenError) {
    return errorResponse(err.status, err.message, "FORBIDDEN");
  }
  if (err instanceof BadRequestError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof NotFoundError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof UsageLimitExceededError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof IllegalTransitionError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof ProjectNotFoundError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof InvalidArtifactError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof InvalidAuditError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof InvalidChatTurnError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof PrdNotFoundError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof PrdSectionNotFoundError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof InvalidPrdError) {
    return errorResponse(err.status, err.message, err.code);
  }
  // AP-01: the pipeline is LOCKED until the PRD is approved (`assertPrdApproved`).
  if (err instanceof PrdNotApprovedError) {
    return errorResponse(err.status, err.message, err.code);
  }
  // Pipeline — Decompose (PIPE-FR-01).
  if (err instanceof InvalidDecompositionError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof DecompositionNotFoundError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (err instanceof DecomposeNotApprovedError) {
    return errorResponse(err.status, err.message, err.code);
  }
  if (isPrismaRecordNotFound(err)) {
    return errorResponse(404, "Resource not found", "NOT_FOUND");
  }
  return errorResponse(500, "Internal server error", "INTERNAL");
}
