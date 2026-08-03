"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Markdown } from "./Markdown";
import { postSseStream } from "./consume-sse";
import {
  missingSectionsMessage,
  reduceStreamEvent,
  streamAnnouncement,
  type SectionControl,
  type StreamState,
} from "./prd-chat-logic";

/** The current PRD, projected to the fields the viewer/editor needs. */
export interface PrdArtifactView {
  readonly body: string;
  readonly version: number;
}

/** What kind of streaming generation is currently in flight. */
type Activity =
  | { readonly kind: "generate"; readonly stream: StreamState }
  | {
      readonly kind: "section";
      readonly section: number;
      readonly stream: StreamState;
    };

/**
 * PRD viewer / editor with generation and per-section regeneration
 * (PRD-FR-03/04/05).
 *
 *  - **Generate** (`POST …/prd/generate`) streams the full 21-section document; on
 *    `done` any `missingSections` drift is surfaced and the workspace refreshes.
 *  - **Edit** (PRD-FR-04) swaps the read-only Markdown for a `<textarea>`; Save
 *    `PUT …/prd` writes a NEW version (which re-locks approval) and refreshes.
 *  - **Regenerate section** (PRD-FR-05) streams one top-level numbered section from
 *    `POST …/prd/sections/:n`; the server splices it back by byte range and the
 *    workspace refreshes onto the new version.
 *
 * The server data (body, version, section list, approval) is owned by the Server
 * Component; every mutation ends in `router.refresh()` so the pane re-renders from
 * the persisted truth rather than optimistic client state. Streaming progress is
 * shown live in an `aria-live` region (ACC-03); a `role="status"` region announces
 * phase transitions. All controls are real, keyboard-operable `<button>`s (ACC-02).
 */
export function PrdDocument({
  projectId,
  artifact,
  sections,
}: {
  projectId: string;
  artifact: PrdArtifactView | null;
  sections: readonly SectionControl[];
}) {
  const router = useRouter();
  const [activity, setActivity] = useState<Activity | null>(null);
  const activityRef = useRef<Activity | null>(null);
  const [mode, setMode] = useState<"view" | "edit">("view");
  const [editText, setEditText] = useState(artifact?.body ?? "");
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const statusId = useId();
  const editId = useId();

  const busy = activity !== null || saving;

  function setActivityState(next: Activity | null) {
    activityRef.current = next;
    setActivity(next);
  }

  async function runStream(
    kind: "generate" | "section",
    url: string,
    section?: number,
  ) {
    if (busy) {
      return;
    }
    setNotice(null);
    const start: Activity =
      kind === "generate"
        ? { kind: "generate", stream: { text: "", phase: "streaming" } }
        : {
            kind: "section",
            section: section as number,
            stream: { text: "", phase: "streaming" },
          };
    setActivityState(start);

    await postSseStream(url, kind === "section" ? {} : undefined, (evt) => {
      const current = activityRef.current;
      if (!current) {
        return;
      }
      setActivityState({
        ...current,
        stream: reduceStreamEvent(current.stream, evt),
      });
    });

    const final = activityRef.current;
    setActivityState(null);
    if (!final) {
      return;
    }
    if (final.stream.phase === "done") {
      const missing = missingSectionsMessage(final.stream.done);
      setNotice(
        missing ??
          (kind === "generate"
            ? "PRD generated."
            : `Section ${section} regenerated.`),
      );
      router.refresh();
    } else if (final.stream.phase === "error") {
      setNotice(final.stream.error ?? "Generation failed.");
    }
  }

  async function save() {
    setSaveError(null);
    setSaving(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/prd`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: editText }),
        },
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setSaveError(data?.error?.message ?? `Save failed (${res.status}).`);
        return;
      }
      setMode("view");
      setNotice("Saved as a new version. Re-approve the PRD to continue.");
      router.refresh();
    } catch {
      setSaveError("Network error — please try again.");
    } finally {
      setSaving(false);
    }
  }

  const streaming = activity?.stream ?? null;

  return (
    <div className="prd-document">
      <header className="prd-document-header">
        <h3 id="prd-doc-heading">PRD document</h3>
        {artifact ? (
          <p className="prd-document-meta">Version {artifact.version}</p>
        ) : (
          <p className="prd-document-meta">Not generated yet</p>
        )}
      </header>

      <div className="prd-document-actions">
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={busy || mode === "edit"}
          onClick={() =>
            void runStream(
              "generate",
              `/api/projects/${encodeURIComponent(projectId)}/prd/generate`,
            )
          }
        >
          {activity?.kind === "generate"
            ? "Generating…"
            : artifact
              ? "Regenerate whole PRD"
              : "Generate PRD"}
        </button>
        {artifact && mode === "view" ? (
          <button
            type="button"
            className="btn btn-small"
            disabled={busy}
            onClick={() => {
              setEditText(artifact.body);
              setSaveError(null);
              setMode("edit");
            }}
          >
            Edit
          </button>
        ) : null}
      </div>

      {notice ? (
        <p className="prd-notice" role="status">
          {notice}
        </p>
      ) : null}

      {/* Phase transitions announced meaningfully (ACC-03). */}
      <span id={statusId} className="sr-only" role="status" aria-live="polite">
        {streaming
          ? streamAnnouncement(
              activity?.kind === "section" ? "section" : "PRD",
              streaming.phase,
            )
          : ""}
      </span>

      {streaming ? (
        <section className="prd-stream" aria-label="Generation in progress">
          <pre
            className="prd-stream-body"
            aria-live="polite"
            aria-atomic="false"
          >
            {streaming.text}
            {streaming.phase === "streaming" ? (
              <span className="prd-cursor" aria-hidden="true">
                ▋
              </span>
            ) : null}
          </pre>
          {streaming.phase === "error" ? (
            <p className="prd-error-text">{streaming.error}</p>
          ) : null}
        </section>
      ) : null}

      {mode === "edit" && artifact ? (
        <form
          className="prd-edit"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="sr-only" htmlFor={editId}>
            PRD Markdown
          </label>
          <textarea
            id={editId}
            className="prd-edit-input"
            value={editText}
            rows={24}
            disabled={saving}
            onChange={(e) => setEditText(e.target.value)}
          />
          {saveError ? (
            <p className="prd-error-text" role="alert">
              {saveError}
            </p>
          ) : null}
          <div className="prd-edit-actions">
            <button
              type="submit"
              className="btn btn-primary btn-small"
              disabled={saving}
            >
              {saving ? "Saving…" : "Save as new version"}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-small"
              disabled={saving}
              onClick={() => {
                setMode("view");
                setSaveError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {mode === "view" && artifact ? (
        <>
          {sections.length > 0 ? (
            <section className="prd-sections" aria-label="Regenerate a section">
              <h4 className="prd-sections-heading">Sections</h4>
              <ul className="prd-sections-list">
                {sections.map((section) => {
                  const active =
                    activity?.kind === "section" &&
                    activity.section === section.number;
                  return (
                    <li key={section.number} className="prd-section-row">
                      <span className="prd-section-name">
                        {section.number}. {section.title}
                      </span>
                      <button
                        type="button"
                        className="btn btn-small btn-secondary"
                        disabled={busy}
                        aria-label={`Regenerate section ${section.number}: ${section.title}`}
                        onClick={() =>
                          void runStream(
                            "section",
                            `/api/projects/${encodeURIComponent(
                              projectId,
                            )}/prd/sections/${section.number}`,
                            section.number,
                          )
                        }
                      >
                        {active ? "Regenerating…" : "Regenerate"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          <article aria-labelledby="prd-doc-heading" className="prd-body">
            <Markdown>{artifact.body}</Markdown>
          </article>
        </>
      ) : null}

      {!artifact && mode === "view" && !streaming ? (
        <div className="empty-state" role="status">
          <p>
            No PRD yet. Once the conversation has captured the idea, generate
            the PRD to review, edit and approve it.
          </p>
        </div>
      ) : null}
    </div>
  );
}
