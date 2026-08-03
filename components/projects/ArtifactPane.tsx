import Link from "next/link";

import { Markdown } from "@/components/prd/Markdown";
import type { Artifact } from "@/lib/projects/artifacts";

import { artifactKey, artifactLabel, formatDateTime } from "./project-logic";

/**
 * Artifact viewer pane for the project workspace (Projects & State §4).
 *
 * Shows the CURRENT version of every artifact the project has generated (the
 * checkpoint's `artifacts`) and renders the selected one's Markdown body.
 *
 * Selection is a real `<Link>` that sets `?artifact=<kind>:<name>` — navigation,
 * not client state — so it is keyboard-operable, shareable, and back/forward
 * works. `aria-current="true"` marks the open artifact for screen readers, so the
 * selection is not conveyed by highlight color alone (ACC-04).
 *
 * The body is rendered as formatted Markdown via the shared `<Markdown>`
 * component, which does NOT render raw HTML — so stored Markdown can never
 * inject markup.
 */
export function ArtifactPane({
  artifacts,
  selected,
}: {
  artifacts: readonly Artifact[];
  selected: Artifact | null;
}) {
  if (artifacts.length === 0) {
    return (
      <div className="empty-state" role="status">
        <h3>No artifacts yet</h3>
        <p>
          Generated documents — the PRD, product vision, feature docs and agent
          definitions — will appear here as the project progresses.
        </p>
      </div>
    );
  }

  return (
    <div className="artifact-pane">
      <nav className="artifact-list" aria-label="Artifacts">
        <ul>
          {artifacts.map((artifact) => {
            const key = artifactKey(artifact.kind, artifact.name);
            const isSelected = selected?.id === artifact.id;
            return (
              <li key={artifact.id}>
                <Link
                  href={`?artifact=${encodeURIComponent(key)}`}
                  className={
                    isSelected
                      ? "artifact-link artifact-link-current"
                      : "artifact-link"
                  }
                  aria-current={isSelected ? "true" : undefined}
                >
                  <span className="artifact-link-name">
                    {artifactLabel(artifact.kind, artifact.name)}
                  </span>
                  <span className="artifact-link-version">
                    v{artifact.version}
                    {isSelected ? (
                      <span className="sr-only"> (currently open)</span>
                    ) : null}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      {selected ? (
        <article
          className="artifact-body-wrap"
          aria-labelledby="artifact-heading"
        >
          <header className="artifact-body-header">
            <h3 id="artifact-heading">
              {artifactLabel(selected.kind, selected.name)}
            </h3>
            <p className="artifact-body-meta">
              Version {selected.version} · saved{" "}
              <time dateTime={selected.updatedAt.toISOString()}>
                {formatDateTime(selected.updatedAt)}
              </time>
            </p>
          </header>
          <div className="artifact-body">
            <Markdown>{selected.body}</Markdown>
          </div>
        </article>
      ) : null}
    </div>
  );
}
