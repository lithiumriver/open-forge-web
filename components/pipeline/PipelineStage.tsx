"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Markdown } from "@/components/prd/Markdown";
import { postSseStream } from "@/components/prd/consume-sse";
import {
  reduceStreamEvent,
  type StreamState,
} from "@/components/prd/prd-chat-logic";

import {
  STAGE_COPY,
  stageApprovalAnnouncement,
  stageApprovalView,
  stageStreamAnnouncement,
  type StageApprovalFacts,
  type StageId,
} from "./pipeline-logic";

/** One rendered artifact of a stage (vision / feature / agent), client-safe. */
export interface StageArtifactView {
  readonly id: string;
  /** Display name, e.g. "Product vision" or "Agent: frontend-engineer". */
  readonly label: string;
  readonly version: number;
  readonly body: string;
}

/**
 * ONE PIPELINE STAGE — the client surface for the decompose stage (PIPE-FR-01).
 *
 * It composes the three reused patterns rather than re-inventing them:
 *  - **Generate + stream** — POSTs to the stage's SSE `…/generate` route and folds
 *    the `delta`/`done`/`error` frames with the PRD Chat's tested pure logic
 *    (`postSseStream` + `reduceStreamEvent`); a 409 (PRD not approved) or 429
 *    (usage limit) arrives as the stream's error text, verbatim from the server.
 *  - **Artifact viewer** — the current vision/feature/agent Markdown rendered
 *    read-only in a `<pre>` (React escapes it), selected with keyboard-operable
 *    controls and `aria-current` (not color alone, ACC-04).
 *  - **Approval checkpoint** — mirrors `PrdApprovalPanel`: a real `<button>` POSTing
 *    the stage's `…/approve` route, its state carried by TEXT via `stageApprovalView`.
 *
 * The server data (artifacts, versions, approval) is owned by the Server Component
 * (`PipelinePanel`); every mutation ends in `router.refresh()` so the stage
 * re-renders from the persisted truth. Streaming progress and approval/status
 * transitions are announced via `aria-live`/`role="status"` regions (ACC-03); all
 * controls are keyboard-operable with a visible focus ring (ACC-02).
 */
export function PipelineStage({
  projectId,
  stage,
  unlocked,
  lockedReason,
  optional,
  artifacts,
  approvalFacts,
}: {
  projectId: string;
  stage: StageId;
  /** The PRD is approved — the entry gate for generating this stage. */
  unlocked: boolean;
  /** Why the stage is locked, shown as TEXT when `!unlocked`. */
  lockedReason: string;
  /** Decompose is recommended-but-OPTIONAL; the agent-team stage is not. */
  optional: boolean;
  artifacts: readonly StageArtifactView[];
  approvalFacts: StageApprovalFacts;
}) {
  const router = useRouter();
  const copy = STAGE_COPY[stage];

  const [stream, setStream] = useState<StreamState | null>(null);
  const streamRef = useRef<StreamState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(
    artifacts[0]?.id ?? null,
  );

  const streamStatusId = useId();
  const approvalStatusId = useId();

  const generating = stream !== null && stream.phase === "streaming";
  const busy = generating || approving;

  const view = stageApprovalView(stage, approvalFacts);
  const selected =
    artifacts.find((a) => a.id === selectedId) ?? artifacts[0] ?? null;

  function pushStream(next: StreamState) {
    streamRef.current = next;
    setStream(next);
  }

  async function generate() {
    if (busy) {
      return;
    }
    setNotice(null);
    setApproveError(null);
    pushStream({ text: "", phase: "streaming" });

    await postSseStream(
      `/api/projects/${encodeURIComponent(projectId)}/${stage}/generate`,
      undefined,
      (evt) => {
        pushStream(
          reduceStreamEvent(
            streamRef.current ?? { text: "", phase: "streaming" },
            evt,
          ),
        );
      },
    );

    const final = streamRef.current;
    if (final && final.phase === "done") {
      setNotice(`${copy.Noun} generated. Review it, then approve it.`);
      streamRef.current = null;
      setStream(null);
      router.refresh();
    } else if (final && final.phase === "error") {
      setNotice(final.error ?? `${copy.Noun} generation failed.`);
      // Leave `stream` set so the error text stays visible; it is no longer busy.
    }
  }

  async function approve() {
    if (busy) {
      return;
    }
    setApproveError(null);
    setApproving(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/${stage}/approve`,
        { method: "POST" },
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setApproveError(
          data?.error?.message ?? `Approval failed (${res.status}).`,
        );
        return;
      }
      router.refresh();
    } catch {
      setApproveError("Network error — please try again.");
    } finally {
      setApproving(false);
    }
  }

  return (
    <section
      className={`pipeline-stage pipeline-stage-${view.state}`}
      aria-labelledby={`pipeline-stage-${stage}-heading`}
    >
      <header className="pipeline-stage-header">
        <h4
          id={`pipeline-stage-${stage}-heading`}
          className="pipeline-stage-title"
        >
          {copy.Noun}
        </h4>
        <span className="pipeline-stage-tag">{view.tag}</span>
      </header>

      {optional ? (
        <p className="pipeline-stage-optional">
          Recommended for large PRDs, but <strong>optional</strong>. You can
          skip this step.
        </p>
      ) : null}

      {!unlocked ? (
        <p className="pipeline-stage-locked" role="status">
          Locked. {lockedReason}
        </p>
      ) : (
        <div className="pipeline-stage-actions">
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={busy}
            onClick={() => void generate()}
          >
            {generating
              ? "Generating…"
              : artifacts.length > 0
                ? copy.regenerateLabel
                : copy.generateLabel}
          </button>
        </div>
      )}

      {notice ? (
        <p className="prd-notice" role="status">
          {notice}
        </p>
      ) : null}

      {/* Stream phase transitions announced meaningfully, not per token (ACC-03). */}
      <span
        id={streamStatusId}
        className="sr-only"
        role="status"
        aria-live="polite"
      >
        {stream ? stageStreamAnnouncement(stage, stream.phase) : ""}
      </span>

      {stream ? (
        <section className="prd-stream" aria-label={`${copy.Noun} generation`}>
          <pre
            className="prd-stream-body"
            aria-live="polite"
            aria-atomic="false"
          >
            {stream.text}
            {stream.phase === "streaming" ? (
              <span className="prd-cursor" aria-hidden="true">
                ▋
              </span>
            ) : null}
          </pre>
          {stream.phase === "error" ? (
            <p className="prd-error-text">{stream.error}</p>
          ) : null}
        </section>
      ) : null}

      {artifacts.length > 0 ? (
        <div className="pipeline-artifacts">
          <nav className="artifact-list" aria-label={`${copy.Noun} documents`}>
            <ul>
              {artifacts.map((artifact) => {
                const isSelected = selected?.id === artifact.id;
                return (
                  <li key={artifact.id}>
                    <button
                      type="button"
                      className={
                        isSelected
                          ? "artifact-link artifact-link-current"
                          : "artifact-link"
                      }
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => setSelectedId(artifact.id)}
                    >
                      <span className="artifact-link-name">
                        {artifact.label}
                      </span>
                      <span className="artifact-link-version">
                        v{artifact.version}
                        {isSelected ? (
                          <span className="sr-only"> (currently open)</span>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          {selected ? (
            <article
              className="artifact-body-wrap"
              aria-label={`${selected.label}, version ${selected.version}`}
            >
              <header className="artifact-body-header">
                <h5>{selected.label}</h5>
                <p className="artifact-body-meta">Version {selected.version}</p>
              </header>
              <div className="artifact-body">
                <Markdown>{selected.body}</Markdown>
              </div>
            </article>
          ) : null}
        </div>
      ) : null}

      {unlocked ? (
        <div className="pipeline-stage-approval">
          <p className="pipeline-stage-approval-detail">
            <span className="prd-approval-tag">{view.tag}</span> {view.heading}
          </p>
          <p className="prd-approval-detail">{view.detail}</p>

          {view.canApprove ? (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={busy}
              onClick={() => void approve()}
            >
              {approving
                ? "Approving…"
                : view.state === "stale"
                  ? `Re-approve ${copy.noun}`
                  : `Approve ${copy.noun}`}
            </button>
          ) : null}

          {approveError ? (
            <p className="prd-error-text" role="alert">
              {approveError}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Approval-state transition announced to assistive tech (ACC-03). */}
      <span
        id={approvalStatusId}
        className="sr-only"
        role="status"
        aria-live="polite"
      >
        {stageApprovalAnnouncement(stage, view.state)}
      </span>
    </section>
  );
}
