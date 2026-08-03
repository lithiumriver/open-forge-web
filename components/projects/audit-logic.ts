/**
 * Pure presentational logic for the per-project audit log (PROJ-FR-04: "who did
 * what, when"). Framework-free and DOM-free so it is unit-testable under the
 * existing Node/Vitest harness.
 *
 * The audit `details` column is JSON, so everything here treats it as UNTRUSTED
 * `unknown` and narrows defensively: a row whose shape does not match its action
 * degrades to no detail line rather than throwing in a Server Component.
 */

import type { ArtifactKind } from "@/lib/projects/artifacts";
import type { AuditAction } from "@/lib/projects/audit";
import type { ProjectStatus } from "@/lib/projects/state-machine";

import { artifactLabel, statusLabel } from "./project-logic";

/**
 * Human label for each audit action — the raw enum (`status_changed`) is never
 * shown to the user.
 */
const ACTION_LABELS: Record<AuditAction, string> = {
  project_created: "Project created",
  project_deleted: "Project deleted",
  status_changed: "Status changed",
  artifact_saved: "Artifact saved",
  artifact_approved: "Artifact approved",
  export_downloaded: "Export downloaded",
  build_action_approved: "Build action approved",
  build_action_denied: "Build action denied",
};

/**
 * Human label for an action. Falls back to de-snake-casing an unknown value, so
 * an action added to the enum by another agent still renders readably instead of
 * leaking `build_action_approved` into the UI.
 */
export function auditActionLabel(action: string): string {
  const known = ACTION_LABELS[action as AuditAction];
  if (known) {
    return known;
  }
  const words = action.replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Narrow an unknown JSON value to a plain object. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The detail line for one entry: WHAT was acted on, in words.
 *
 *   status_changed    -> "Draft → PRD ready"
 *   artifact_saved    -> "Feature: projects-state (v2)"
 *   export_downloaded -> "Markdown — PRD" / "Project zip"
 *
 * Returns `""` when the row carries nothing worth showing.
 */
export function auditDetailsSummary(action: string, details: unknown): string {
  const data = asRecord(details);
  if (!data) {
    return "";
  }

  switch (action) {
    case "project_created":
    case "project_deleted": {
      const title = asString(data.title);
      return title ? `“${title}”` : "";
    }

    case "status_changed": {
      const from = asString(data.from);
      const to = asString(data.to);
      if (!from || !to) {
        return "";
      }
      return `${statusLabel(from as ProjectStatus)} → ${statusLabel(to as ProjectStatus)}`;
    }

    case "artifact_saved":
    case "artifact_approved": {
      const kind = asString(data.kind);
      const name = asString(data.name);
      if (!kind || !name) {
        return "";
      }
      const label = artifactLabel(kind as ArtifactKind, name);
      const version =
        typeof data.version === "number" ? ` (v${data.version})` : "";
      return `${label}${version}`;
    }

    case "export_downloaded": {
      const format = asString(data.format);
      if (format === "zip") {
        return "Project zip";
      }
      if (format !== "md") {
        return "";
      }
      const kind = asString(data.kind);
      const name = asString(data.name);
      if (!kind || !name) {
        return "Markdown";
      }
      return `Markdown — ${artifactLabel(kind as ArtifactKind, name)}`;
    }

    case "build_action_approved":
    case "build_action_denied": {
      const summary = asString(data.summary);
      const tool = asString(data.tool);
      return summary ?? tool ?? "";
    }

    default:
      return "";
  }
}

/**
 * WHO performed the action. The audit row stores only the actor's user id, and a
 * project's trail is owner-scoped, so in practice every entry is the viewer's
 * own. We resolve that to their email and fall back to a neutral, non-leaking
 * label for anything else — another user's email is never inferred or shown.
 */
export function auditActorLabel(
  actorUserId: string,
  viewer: { id: string; email?: string | null },
): string {
  if (actorUserId === viewer.id) {
    return viewer.email ?? "You";
  }
  return "Another user";
}
