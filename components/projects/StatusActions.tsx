"use client";

import { useId, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import type { ProjectStatus } from "@/lib/projects/state-machine";
import { statusActions, statusAnnouncement } from "./project-logic";

/**
 * Lifecycle controls for the project workspace (Vision §10).
 *
 * The buttons rendered are EXACTLY the checkpoint's `nextStatuses` — the legal
 * transitions out of the current state, straight from the state machine — so an
 * illegal transition is never offered. Each posts `{ status }` to
 * `PATCH /api/projects/:id`, which re-validates the transition server-side (the
 * client is not trusted) and, on success, clears any pending `errorMessage`
 * overlay. `router.refresh()` then re-renders the server checkpoint.
 *
 * Every button is a real `<button>` (ACC-02) and the resulting status change is
 * announced in an `aria-live` region (ACC-03).
 */
export function StatusActions({
  projectId,
  nextStatuses,
}: {
  projectId: string;
  nextStatuses: readonly ProjectStatus[];
}) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState<ProjectStatus | null>(null);
  const [isPending, startTransition] = useTransition();

  const statusId = useId();
  const actions = statusActions(nextStatuses);

  async function advance(status: ProjectStatus) {
    setSaving(status);
    setMessage("");
    setFailed(false);
    try {
      const res = await fetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setFailed(true);
        setMessage(
          data?.error?.message ??
            `Could not update the project (${res.status}).`,
        );
        setSaving(null);
        return;
      }
      setFailed(false);
      setMessage(statusAnnouncement(status));
      setSaving(null);
      startTransition(() => router.refresh());
    } catch {
      setFailed(true);
      setMessage("Network error — please try again.");
      setSaving(null);
    }
  }

  if (actions.length === 0) {
    return (
      <p className="status-actions-terminal">
        This project is complete — there are no further lifecycle steps.
      </p>
    );
  }

  const busy = saving !== null || isPending;

  return (
    <div className="status-actions">
      <h2 className="pane-heading" id={`${statusId}-heading`}>
        Next step
      </h2>
      <div
        className="status-actions-row"
        role="group"
        aria-labelledby={`${statusId}-heading`}
      >
        {actions.map((action) => (
          <button
            key={action.status}
            type="button"
            className="btn btn-small"
            disabled={busy}
            aria-describedby={statusId}
            onClick={() => void advance(action.status)}
          >
            {saving === action.status ? "Saving…" : action.label}
          </button>
        ))}
      </div>
      <p
        id={statusId}
        className={failed ? "form-status form-status-error" : "form-status"}
        role="status"
        aria-live="polite"
      >
        {message}
      </p>
    </div>
  );
}
