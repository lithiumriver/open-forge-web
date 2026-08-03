"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

/**
 * The non-terminal error overlay (Vision §10: "errors surface as a non-terminal
 * `error` overlay on the current state with retry").
 *
 * An error is NOT a lifecycle state — it is a message hanging off whatever state
 * the project is already in, so this renders as a banner above the workspace and
 * the project stays fully usable underneath.
 *
 * "Retry" here re-reads the project's checkpoint from the server
 * (`router.refresh()`), which is the honest extent of what the client can do
 * today: the server clears `errorMessage` when the project next transitions
 * successfully (see `updateProject`), and there is no endpoint to re-run a failed
 * step or clear the error on its own. So retrying a transient failure means
 * re-attempting the step via the "Next step" controls; this button re-syncs the
 * checkpoint and tells the user so.
 *
 * `role="alert"` announces the failure as soon as it renders (ACC-03), and the
 * banner leads with the word "Error" — the red tint is not carrying the meaning
 * (ACC-04).
 */
export function ErrorOverlay({ message }: { message: string }) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [isPending, startTransition] = useTransition();

  function retry() {
    setNote("Reloading the last checkpoint…");
    startTransition(() => {
      router.refresh();
      setNote("Checkpoint reloaded. Re-attempt the step under “Next step”.");
    });
  }

  return (
    <div className="error-overlay" role="alert">
      <div className="error-overlay-body">
        <p className="error-overlay-title">
          Error — the last step did not finish
        </p>
        <p className="error-overlay-message">{message}</p>
        <p className="form-status" role="status" aria-live="polite">
          {note}
        </p>
      </div>
      <button
        type="button"
        className="btn btn-small"
        disabled={isPending}
        onClick={retry}
      >
        {isPending ? "Retrying…" : "Retry"}
      </button>
    </div>
  );
}
