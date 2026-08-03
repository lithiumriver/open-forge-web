"use client";

import { useId, useRef, useState } from "react";

import { Markdown } from "./Markdown";
import { postSseStream } from "./consume-sse";
import {
  reduceStreamEvent,
  streamAnnouncement,
  type StreamState,
} from "./prd-chat-logic";

/** A persisted turn, projected to the client-safe fields the thread renders. */
export interface ChatTurnView {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  /** `false` for the residue of a dropped stream (feature §6 scenario #5). */
  readonly complete: boolean;
}

/**
 * The PRD Chat thread (PRD-FR-01/02).
 *
 * A Server Component loads the persisted turns; this client component renders them
 * and the composer. On submit it POSTs to `/api/chat` and appends the assistant's
 * reply TOKEN BY TOKEN as the SSE `delta` frames arrive (`postSseStream`), so the
 * user sees the response form in real time (NF-02).
 *
 * ## Accessibility (ACC-02/03/04)
 *  - The in-flight assistant message renders inside an `aria-live="polite"` region
 *    so a screen reader hears the reply as it settles; a separate `role="status"`
 *    region announces the PHASE transitions (responding / complete / failed)
 *    meaningfully, rather than spamming one announcement per token.
 *  - The composer is a real `<form>` with a labelled `<textarea>` and a real submit
 *    `<button>`; it is fully keyboard-operable and shows a visible focus ring.
 *  - Double-submit is blocked while a turn is in flight; a dropped/failed stream
 *    keeps whatever text arrived and surfaces the error as TEXT (not color alone).
 */
export function PrdChat({
  projectId,
  initialTurns,
}: {
  projectId: string;
  initialTurns: readonly ChatTurnView[];
}) {
  const [turns, setTurns] = useState<ChatTurnView[]>([...initialTurns]);
  const [draft, setDraft] = useState("");
  const [stream, setStream] = useState<StreamState | null>(null);
  const streamRef = useRef<StreamState | null>(null);

  const inputId = useId();
  const statusId = useId();

  const busy = stream !== null && stream.phase === "streaming";

  function pushStream(next: StreamState) {
    streamRef.current = next;
    setStream(next);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = draft.trim();
    if (content.length === 0 || busy) {
      return;
    }

    // A UUID idempotency key: retrying a dropped turn reuses its user row rather
    // than appending a duplicate (see `lib/chat/messages.ts`). `crypto.randomUUID`
    // is available in every browser and Node runtime this app targets.
    const clientTurnId = crypto.randomUUID();

    // Optimistically show the user's turn and start an empty streaming reply.
    setTurns((prev) => [
      ...prev,
      {
        id: `local-user-${clientTurnId}`,
        role: "user",
        content,
        complete: true,
      },
    ]);
    setDraft("");
    pushStream({ text: "", phase: "streaming" });

    await postSseStream(
      "/api/chat",
      { projectId, content, clientTurnId },
      (evt) => {
        const next = reduceStreamEvent(
          streamRef.current ?? { text: "", phase: "streaming" },
          evt,
        );
        pushStream(next);
      },
    );

    // The stream finished (done or error). Commit a completed reply into the
    // thread; on error keep the partial text as an incomplete turn so nothing the
    // user saw is lost, and surface the message.
    const final = streamRef.current;
    if (final && final.phase === "done") {
      setTurns((prev) => [
        ...prev,
        {
          id: `local-assistant-${clientTurnId}`,
          role: "assistant",
          content: final.text,
          complete: true,
        },
      ]);
      pushStreamClear();
    } else if (final && final.phase === "error") {
      if (final.text.length > 0) {
        setTurns((prev) => [
          ...prev,
          {
            id: `local-assistant-partial-${clientTurnId}`,
            role: "assistant",
            content: final.text,
            complete: false,
          },
        ]);
      }
      // Leave `stream` set so the error text stays visible; it is no longer busy.
    }
  }

  function pushStreamClear() {
    streamRef.current = null;
    setStream(null);
  }

  return (
    <div className="prd-chat">
      <ol className="prd-chat-thread" aria-label="Conversation">
        {turns.map((turn) => (
          <li
            key={turn.id}
            className={`prd-msg prd-msg-${turn.role}${
              turn.complete ? "" : " prd-msg-partial"
            }`}
          >
            <span className="prd-msg-role">
              {turn.role === "user" ? "You" : "Assistant"}
              {turn.complete ? null : (
                <span className="prd-msg-flag">
                  {" "}
                  (incomplete — stream dropped)
                </span>
              )}
            </span>
            <div className="prd-msg-body">
              {turn.role === "assistant" ? (
                <Markdown>{turn.content}</Markdown>
              ) : (
                turn.content
              )}
            </div>
          </li>
        ))}

        {stream ? (
          <li
            className={`prd-msg prd-msg-assistant${
              stream.phase === "error" ? " prd-msg-error" : ""
            }`}
          >
            <span className="prd-msg-role">Assistant</span>
            {/* The reply as it streams — polite live region reads it as it settles. */}
            <div
              className="prd-msg-body"
              aria-live="polite"
              aria-atomic="false"
            >
              <Markdown>{stream.text}</Markdown>
              {stream.phase === "streaming" ? (
                <span className="prd-cursor" aria-hidden="true">
                  ▋
                </span>
              ) : null}
            </div>
            {stream.phase === "error" ? (
              <p className="prd-error-text">{stream.error}</p>
            ) : null}
          </li>
        ) : null}
      </ol>

      {/* Phase transitions announced meaningfully, not once per token (ACC-03). */}
      <span id={statusId} className="sr-only" role="status" aria-live="polite">
        {stream ? streamAnnouncement("response", stream.phase) : ""}
      </span>

      <form className="prd-composer" onSubmit={submit}>
        <label className="sr-only" htmlFor={inputId}>
          Your message to the PRD assistant
        </label>
        <textarea
          id={inputId}
          className="prd-composer-input"
          name="message"
          rows={3}
          placeholder="Describe your idea, or answer the assistant's question…"
          value={draft}
          disabled={busy}
          aria-describedby={statusId}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <div className="prd-composer-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || draft.trim().length === 0}
          >
            {busy ? "Sending…" : "Send"}
          </button>
          <span className="prd-composer-hint">⌘/Ctrl + Enter to send</span>
        </div>
      </form>
    </div>
  );
}
