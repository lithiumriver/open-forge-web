"use client";

import { useId, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { limitSavedMessage, parseLimitInput } from "./limit-control-logic";

type SaveState =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | { readonly kind: "success"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

/**
 * Per-user limit control for the admin dashboard (Access & Admin, ADMIN-FR-03).
 *
 * Posts `{ limit }` to `PATCH /api/admin/users/:id/limit` — a non-negative
 * integer to set a cap, or `null` (blank field / "Clear") to remove it — then
 * calls `router.refresh()` so the server-rendered usage table re-fetches the
 * new value. All state changes are announced via an `aria-live` status region
 * (ACC-03); the control is entirely keyboard-operable real form elements
 * (ACC-02).
 */
export function LimitControl({
  userId,
  email,
  currentLimit,
}: {
  userId: string;
  email: string;
  currentLimit: number | null;
}) {
  const router = useRouter();
  const [value, setValue] = useState(
    currentLimit === null ? "" : String(currentLimit),
  );
  const [state, setState] = useState<SaveState>({ kind: "idle" });
  const [isPending, startTransition] = useTransition();

  const inputId = useId();
  const statusId = useId();

  async function save(limit: number | null) {
    setState({ kind: "saving" });
    try {
      const res = await fetch(`/api/admin/users/${userId}/limit`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setState({
          kind: "error",
          message: data?.error?.message ?? `Request failed (${res.status}).`,
        });
        return;
      }
      const data = (await res.json()) as {
        user: { monthlyTokenLimit: number | null };
      };
      const newLimit = data.user.monthlyTokenLimit;
      setValue(newLimit === null ? "" : String(newLimit));
      setState({ kind: "success", message: limitSavedMessage(newLimit) });
      // Re-render the server component table with the persisted value.
      startTransition(() => router.refresh());
    } catch {
      setState({
        kind: "error",
        message: "Network error — please try again.",
      });
    }
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseLimitInput(value);
    if (!parsed.ok) {
      setState({ kind: "error", message: parsed.error });
      return;
    }
    void save(parsed.limit);
  }

  const busy = isPending || state.kind === "saving";

  return (
    <form className="limit-control" onSubmit={onSubmit}>
      <label className="sr-only" htmlFor={inputId}>
        Token limit for {email}
      </label>
      <input
        id={inputId}
        className="limit-input"
        name="limit"
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder="No limit"
        value={value}
        aria-describedby={statusId}
        disabled={busy}
        onChange={(event) => setValue(event.target.value)}
      />
      <button type="submit" className="btn btn-small" disabled={busy}>
        {busy ? "Saving…" : "Set"}
      </button>
      <button
        type="button"
        className="btn btn-small btn-secondary"
        disabled={busy}
        onClick={() => {
          setValue("");
          void save(null);
        }}
      >
        Clear
      </button>
      <span
        id={statusId}
        className={
          state.kind === "error"
            ? "limit-status limit-status-error"
            : "limit-status"
        }
        role="status"
        aria-live="polite"
      >
        {state.kind === "success" || state.kind === "error"
          ? state.message
          : ""}
      </span>
    </form>
  );
}
