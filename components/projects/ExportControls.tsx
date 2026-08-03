import type { ArtifactKind } from "@/lib/projects/artifacts";

import { artifactExportUrl, projectZipExportUrl } from "./project-logic";

/**
 * Export controls (PROJ-FR-03 / PROJ-US-02): download the selected artifact as
 * Markdown, or the whole project's docs as a zip.
 *
 * These are plain `<a download>` links to `GET /api/projects/:id/export`, NOT
 * fetch + blob: the route already sets `Content-Disposition: attachment` with the
 * right filename, so a navigation to it is a real browser download and the server
 * stays the single source of truth for the file name. Links are natively
 * keyboard-operable and get the shared `:focus-visible` ring (ACC-02).
 *
 * A Server Component — no client JS is needed to download a file.
 */
export function ExportControls({
  projectId,
  selected,
}: {
  projectId: string;
  /** The artifact currently open in the viewer, if any. */
  selected: { kind: ArtifactKind; name: string; label: string } | null;
}) {
  return (
    <div className="export-controls">
      <h2 className="sr-only">Export</h2>
      {selected ? (
        <a
          className="btn btn-small"
          href={artifactExportUrl(projectId, selected.kind, selected.name)}
          download
        >
          Download {selected.label} as Markdown
        </a>
      ) : null}
      <a
        className="btn btn-small"
        href={projectZipExportUrl(projectId)}
        download
      >
        Download project as zip
      </a>
    </div>
  );
}
