/**
 * Pure, framework-free helpers for the Projects & State UI (project list,
 * workspace shell, export controls). Kept OUT of the components — exactly like
 * `components/admin/limit-control-logic.ts` — so the load-bearing presentational
 * logic is unit-testable under the existing Node/Vitest harness with no DOM.
 *
 * Everything imported here is `import type` only, so nothing from the
 * `server-only` persistence layer is ever pulled into the client bundle.
 */

import type { ArtifactKind } from "@/lib/projects/artifacts";
import type { ProjectStatus } from "@/lib/projects/state-machine";

/* --- Lifecycle status (Vision §10) ------------------------------------- */

/**
 * Human label for every lifecycle state. This TEXT is what the UI shows —
 * status is never encoded by color alone (ACC-04); the badge tint is decoration
 * layered on top of these words.
 */
const STATUS_LABELS: Record<ProjectStatus, string> = {
  draft: "Draft",
  prd_ready: "PRD ready",
  decomposed: "Decomposed",
  agents_ready: "Agents ready",
  building: "Building",
  build_paused: "Build paused",
  pr_open: "PR open",
  complete: "Complete",
};

/** One-line explanation of what a state means, for the workspace header. */
const STATUS_DESCRIPTIONS: Record<ProjectStatus, string> = {
  draft: "The PRD has not been finalised yet.",
  prd_ready: "The PRD is approved and ready to decompose.",
  decomposed: "The PRD is split into a product vision and feature docs.",
  agents_ready: "The agent team is generated and the build can start.",
  building: "A build is running.",
  build_paused: "The build is paused and can be resumed.",
  pr_open: "A pull request is open for review.",
  complete: "This project is complete.",
};

/** The visible status word, e.g. `build_paused` -> "Build paused". */
export function statusLabel(status: ProjectStatus): string {
  return STATUS_LABELS[status];
}

/** A short sentence describing the current lifecycle state. */
export function statusDescription(status: ProjectStatus): string {
  return STATUS_DESCRIPTIONS[status];
}

/**
 * CSS classes for the status badge. The tint is PURELY supplementary — the badge
 * always renders {@link statusLabel} inside it, so removing color loses nothing
 * (ACC-04).
 */
export function statusBadgeClass(status: ProjectStatus): string {
  return `badge badge-status badge-status-${status.replace(/_/g, "-")}`;
}

/** Sentence announced to assistive tech when the status changes (ACC-03). */
export function statusAnnouncement(status: ProjectStatus): string {
  return `Project status is now ${statusLabel(status)}.`;
}

/** One lifecycle action offered by the workspace, derived from `nextStatuses`. */
export interface StatusAction {
  readonly status: ProjectStatus;
  /** Button text, e.g. "Mark as PRD ready". */
  readonly label: string;
}

/** Verbs that read better than a generic "Mark as …" for the build states. */
const STATUS_ACTION_LABELS: Partial<Record<ProjectStatus, string>> = {
  building: "Start build",
  build_paused: "Pause build",
  pr_open: "Open pull request",
  complete: "Mark complete",
};

/**
 * Turn the checkpoint's `nextStatuses` (the state machine's legal transitions —
 * the single source of truth) into the exact set of controls the workspace
 * renders. Nothing else is offered: an illegal transition is never a button.
 */
export function statusActions(
  nextStatuses: readonly ProjectStatus[],
): StatusAction[] {
  return nextStatuses.map((status) => ({
    status,
    label: STATUS_ACTION_LABELS[status] ?? `Mark as ${statusLabel(status)}`,
  }));
}

/* --- Artifacts ---------------------------------------------------------- */

const ARTIFACT_KIND_LABELS: Record<ArtifactKind, string> = {
  prd: "PRD",
  vision: "Product vision",
  feature: "Feature",
  agent: "Agent",
};

/** The singleton kinds carry no meaningful slug, so their label is just the kind. */
const SINGLETON_KINDS: readonly string[] = ["prd", "vision"];

/** Display name for an artifact, e.g. "PRD", "Feature: projects-state". */
export function artifactLabel(kind: ArtifactKind, name: string): string {
  const kindLabel = ARTIFACT_KIND_LABELS[kind];
  return SINGLETON_KINDS.includes(kind) ? kindLabel : `${kindLabel}: ${name}`;
}

/** Stable `?artifact=` key identifying one artifact in the workspace URL. */
export function artifactKey(kind: ArtifactKind, name: string): string {
  return `${kind}:${name}`;
}

const ARTIFACT_KINDS: readonly string[] = ["prd", "vision", "feature", "agent"];

/**
 * Parse an `?artifact=` key back into a (kind, name) pair. Returns `null` for
 * anything malformed or for an unknown kind — the workspace then falls back to
 * the first artifact rather than trusting the query string.
 */
export function parseArtifactKey(
  raw: string | undefined | null,
): { kind: ArtifactKind; name: string } | null {
  if (typeof raw !== "string") {
    return null;
  }
  const separator = raw.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  const kind = raw.slice(0, separator);
  const name = raw.slice(separator + 1);
  if (!ARTIFACT_KINDS.includes(kind) || name.length === 0) {
    return null;
  }
  return { kind: kind as ArtifactKind, name };
}

/* --- Export (PROJ-FR-03) ------------------------------------------------ */

/**
 * URL for the single-artifact Markdown download. The server sets
 * `Content-Disposition: attachment`, so a plain link to this is a real browser
 * download — no client-side blob juggling.
 */
export function artifactExportUrl(
  projectId: string,
  kind: ArtifactKind,
  name: string,
): string {
  const query = new URLSearchParams({ format: "md", kind, name });
  return `/api/projects/${encodeURIComponent(projectId)}/export?${query.toString()}`;
}

/** URL for the whole-project zip download (`docs/` + `.claude/agents/`). */
export function projectZipExportUrl(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/export?format=zip`;
}

/* --- Misc --------------------------------------------------------------- */

/**
 * Deterministic UTC timestamp, e.g. "2026-07-13 09:41 UTC". Fixed to UTC on
 * purpose: these strings are produced in Server Components, so a locale/timezone
 * dependent format would risk a hydration mismatch and would not be testable.
 */
export function formatDateTime(value: Date | string): string {
  const date = typeof value === "string" ? new Date(value) : value;
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Shape-check a project id from the URL BEFORE it reaches the database. A
 * malformed id is a 404 (`notFound()`), not a 500 from the uuid column.
 */
export function isProjectId(value: string): boolean {
  return UUID_RE.test(value);
}

/** Validation of the "New project" title field, mirroring the server's rule. */
export type ParsedTitle =
  | { readonly ok: true; readonly title: string }
  | { readonly ok: false; readonly error: string };

/** Same bound the API enforces, so the client fails fast with the same message. */
export const TITLE_MAX = 200;

export function parseTitleInput(raw: string): ParsedTitle {
  const title = raw.trim();
  if (title.length === 0) {
    return { ok: false, error: "Enter a project title." };
  }
  if (title.length > TITLE_MAX) {
    return {
      ok: false,
      error: `Keep the title to ${TITLE_MAX} characters or fewer.`,
    };
  }
  return { ok: true, title };
}
