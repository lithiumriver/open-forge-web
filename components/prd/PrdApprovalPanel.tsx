"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";

import {
  approvalAnnouncement,
  approvalView,
  type ApprovalView,
} from "./prd-chat-logic";

/** The approval facts the panel renders, projected from `PrdApprovalState`. */
export interface ApprovalProps {
  readonly currentVersion: number | null;
  readonly approvedVersion: number | null;
  readonly approved: boolean;
}

/**
 * THE BLOCKING APPROVAL PANEL (PRD-FR-06 / AP-01).
 *
 * Renders the three version-strict states from {@link approvalView} — `locked`
 * (never approved), `approved` (current version approved) and `stale` (approved an
 * older version; edited-since-approval → re-approve to continue) — plus `no-prd`.
 * State is carried by TEXT, never color alone (ACC-04): the heading and detail
 * spell out exactly where the pipeline stands.
 *
 *  - Approve (`POST …/prd/approve`) advances `draft → prd_ready` and refreshes.
 *  - The "next stage" control is DISABLED until the current version is approved, so
 *    the gate is visible: the pipeline cannot proceed on an unapproved PRD.
 *  - Every transition is announced via a `role="status"` region (ACC-03); the
 *    Approve button is a real, keyboard-operable `<button>` with a visible focus
 *    ring (ACC-02).
 */
export function PrdApprovalPanel({
  projectId,
  approval,
}: {
  projectId: string;
  approval: ApprovalProps;
}) {
  const router = useRouter();
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nextNote, setNextNote] = useState<string | null>(null);

  const statusId = useId();
  const view: ApprovalView = approvalView(approval);

  async function approve() {
    setError(null);
    setApproving(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/prd/approve`,
        { method: "POST" },
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setError(data?.error?.message ?? `Approval failed (${res.status}).`);
        return;
      }
      router.refresh();
    } catch {
      setError("Network error — please try again.");
    } finally {
      setApproving(false);
    }
  }

  return (
    <section
      className={`prd-approval prd-approval-${view.state}`}
      aria-labelledby="prd-approval-heading"
    >
      <h3 id="prd-approval-heading" className="prd-approval-heading">
        {/* A short text tag makes the state legible without relying on color. */}
        <span className="prd-approval-tag">
          {view.state === "approved" ? "Approved" : "Action required"}
        </span>{" "}
        {view.heading}
      </h3>
      <p className="prd-approval-detail">{view.detail}</p>

      {view.canApprove ? (
        <button
          type="button"
          className="btn btn-primary"
          disabled={approving}
          onClick={() => void approve()}
        >
          {approving
            ? "Approving…"
            : view.state === "stale"
              ? "Re-approve PRD to continue"
              : "Approve PRD to continue"}
        </button>
      ) : null}

      {error ? (
        <p className="prd-error-text" role="alert">
          {error}
        </p>
      ) : null}

      <div className="prd-next-stage">
        <button
          type="button"
          className="btn btn-small"
          disabled={!view.nextStageUnlocked}
          aria-disabled={!view.nextStageUnlocked}
          onClick={() =>
            setNextNote(
              "The decompose and agent-team stages are below, in the Pipeline panel — approving the PRD is what unlocks them.",
            )
          }
        >
          Continue to decompose →
        </button>
        <span className="prd-next-stage-note">
          {view.nextStageUnlocked
            ? "Unlocked."
            : "Locked until the PRD is approved."}
        </span>
        {nextNote ? <p className="prd-next-stage-detail">{nextNote}</p> : null}
      </div>

      {/* Announce the approval-state transition to assistive tech (ACC-03). */}
      <span id={statusId} className="sr-only" role="status" aria-live="polite">
        {approvalAnnouncement(view.state)}
      </span>
    </section>
  );
}
