"use client";

import { useId, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { parseTitleInput } from "./project-logic";

/**
 * "New project" control on the project list (Projects & State §4).
 *
 * Creates the project through `POST /api/projects` (which starts it in `draft`)
 * and then navigates to its workspace. A real `<form>` with a real `<label>` and
 * a submit `<button>`, so it is keyboard-operable end to end (ACC-02); failures
 * are announced through an `aria-live` region (ACC-03).
 */
export function NewProjectForm() {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [isPending, startTransition] = useTransition();

  const inputId = useId();
  const statusId = useId();

  async function create(name: string) {
    setCreating(true);
    setError("");
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: name }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setError(
          data?.error?.message ?? `Could not create project (${res.status}).`,
        );
        setCreating(false);
        return;
      }
      const data = (await res.json()) as { project: { id: string } };
      setTitle("");
      // Straight into the workspace for the project we just created.
      startTransition(() => router.push(`/projects/${data.project.id}`));
    } catch {
      setError("Network error — please try again.");
      setCreating(false);
    }
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseTitleInput(title);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    void create(parsed.title);
  }

  const busy = creating || isPending;

  return (
    <form className="new-project" onSubmit={onSubmit}>
      <label className="new-project-label" htmlFor={inputId}>
        New project title
      </label>
      <div className="new-project-row">
        <input
          id={inputId}
          className="text-input"
          name="title"
          type="text"
          autoComplete="off"
          placeholder="e.g. Billing revamp"
          value={title}
          aria-describedby={statusId}
          disabled={busy}
          onChange={(event) => setTitle(event.target.value)}
        />
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Creating…" : "New project"}
        </button>
      </div>
      <span
        id={statusId}
        className="form-status form-status-error"
        role="status"
        aria-live="polite"
      >
        {error}
      </span>
    </form>
  );
}
