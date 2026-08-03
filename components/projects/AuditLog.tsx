import type { Audit } from "@/lib/projects/audit";

import {
  auditActionLabel,
  auditActorLabel,
  auditDetailsSummary,
} from "./audit-logic";
import { formatDateTime } from "./project-logic";

/**
 * Per-project audit log (PROJ-FR-04, Acceptance §7 #4) — WHO did WHAT, WHEN.
 *
 * A Server Component: the trail is read from the owner-scoped `listAudit` seam by
 * the page and passed straight in, newest first. No client JS, so it is
 * keyboard-navigable and screen-reader friendly by construction.
 *
 * Accessibility: a real `<table>` with a `<caption>` and scoped column headers, so
 * assistive tech announces each cell against its column. Actions are shown as
 * human labels ("Status changed"), never the raw enum, and timestamps are wrapped
 * in `<time>`.
 */
export function AuditLog({
  entries,
  viewer,
}: {
  entries: readonly Audit[];
  viewer: { id: string; email?: string | null };
}) {
  if (entries.length === 0) {
    return (
      <p className="audit-empty">Nothing has happened on this project yet.</p>
    );
  }

  return (
    <div className="table-scroll">
      <table className="audit-table">
        <caption className="sr-only">
          Audit log for this project, newest first: who performed each action,
          what it was, and when.
        </caption>
        <thead>
          <tr>
            <th scope="col">Who</th>
            <th scope="col">What</th>
            <th scope="col">Details</th>
            <th scope="col">When</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => {
            const details = auditDetailsSummary(entry.action, entry.details);
            return (
              <tr key={entry.id}>
                <td>{auditActorLabel(entry.userId, viewer)}</td>
                <td>{auditActionLabel(entry.action)}</td>
                <td className="audit-details">
                  {details === "" ? "—" : details}
                </td>
                <td className="audit-when">
                  <time dateTime={entry.createdAt.toISOString()}>
                    {formatDateTime(entry.createdAt)}
                  </time>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
