import { BadRequestError } from "@/lib/api/errors";

import {
  ARTIFACT_BODY_MAX,
  isArtifactKind,
  type ArtifactKind,
} from "./artifacts";
import { AUDIT_PAGE_MAX, type AuditOrder } from "./audit";
import { isProjectStatus, type ProjectStatus } from "./state-machine";

/**
 * Request-input validation for the project endpoints (Projects & State).
 *
 * Kept out of the route files because Next.js only permits its own known
 * exports (`GET`/`POST`/`runtime`/…) from a `route.ts`; sharing helpers between
 * routes therefore has to happen through a plain module like this one.
 */

const TITLE_MAX = 200;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validate/normalise a project title: a non-empty string, trimmed, bounded. */
export function parseTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new BadRequestError("`title` must be a string.");
  }
  const title = value.trim();
  if (title.length === 0) {
    throw new BadRequestError("`title` must not be empty.");
  }
  if (title.length > TITLE_MAX) {
    throw new BadRequestError(
      `\`title\` must be at most ${TITLE_MAX} characters.`,
    );
  }
  return title;
}

/** Validate a requested lifecycle state is one of the eight known statuses. */
export function parseStatus(value: unknown): ProjectStatus {
  if (!isProjectStatus(value)) {
    throw new BadRequestError(
      "`status` must be a valid project lifecycle state.",
    );
  }
  return value;
}

/** Validate a `:id` route param is a UUID (400 before touching the DB). */
export function parseProjectId(id: string): string {
  if (!UUID_RE.test(id)) {
    throw new BadRequestError("Invalid project id.");
  }
  return id;
}

/** Validate an artifact `kind` is one of the four known kinds (`?kind=` or body). */
export function parseArtifactKind(value: unknown): ArtifactKind {
  if (!isArtifactKind(value)) {
    throw new BadRequestError(
      "`kind` must be one of `prd`, `vision`, `feature`, `agent`.",
    );
  }
  return value;
}

/**
 * Validate an optional artifact `name` slug. Returns `undefined` when absent so
 * the repository can supply the canonical slug for singleton kinds; the
 * repository (`canonicalArtifactName`) has the final say on slug shape and on
 * which kinds require one.
 */
export function parseArtifactName(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new BadRequestError("`name` must be a string.");
  }
  return value;
}

/** Validate an artifact `body`: a string, bounded (empty Markdown is legal). */
export function parseArtifactBody(value: unknown): string {
  if (typeof value !== "string") {
    throw new BadRequestError("`body` must be a string.");
  }
  if (value.length > ARTIFACT_BODY_MAX) {
    throw new BadRequestError(
      `\`body\` must be at most ${ARTIFACT_BODY_MAX} characters.`,
    );
  }
  return value;
}

/** Validate a `?version=` query param: a positive integer. */
export function parseArtifactVersion(value: string): number {
  const version = Number(value);
  if (!Number.isInteger(version) || version < 1) {
    throw new BadRequestError("`version` must be a positive integer.");
  }
  return version;
}

/** The two export formats (PROJ-FR-03): a single Markdown file, or a docs zip. */
export type ExportFormat = "md" | "zip";

/** Validate `?format=`, defaulting to `zip` (the whole project's docs). */
export function parseExportFormat(value: string | null): ExportFormat {
  if (value === null || value === "zip") {
    return "zip";
  }
  if (value === "md") {
    return "md";
  }
  throw new BadRequestError("`format` must be `md` or `zip`.");
}

/**
 * Validate `?limit=` on the audit log: a positive integer, capped at
 * `AUDIT_PAGE_MAX`. Absent -> `undefined`, so the seam applies its default.
 */
export function parseAuditLimit(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new BadRequestError("`limit` must be a positive integer.");
  }
  return Math.min(limit, AUDIT_PAGE_MAX);
}

/**
 * Validate `?cursor=` on the audit log: an audit row id (UUID). Membership of the
 * project is checked by the seam, against the OWNER-SCOPED project — a cursor from
 * another project is rejected there, never used to page into a foreign trail.
 */
export function parseAuditCursor(value: string | null): string | undefined {
  if (value === null) {
    return undefined;
  }
  if (!UUID_RE.test(value)) {
    throw new BadRequestError("`cursor` must be an audit entry id.");
  }
  return value;
}

/** Validate `?order=`: `desc` (newest first, the default) or `asc`. */
export function parseAuditOrder(value: string | null): AuditOrder | undefined {
  if (value === null) {
    return undefined;
  }
  if (value !== "asc" && value !== "desc") {
    throw new BadRequestError("`order` must be `asc` or `desc`.");
  }
  return value;
}

/** Parse a request body as a JSON object, or throw a typed 400. */
export async function parseJsonObject(req: Request): Promise<object> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new BadRequestError("Request body must be valid JSON.");
  }
  if (typeof body !== "object" || body === null) {
    throw new BadRequestError("Request body must be a JSON object.");
  }
  return body;
}
