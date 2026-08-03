/**
 * Pure, framework-free logic for the PRD Chat UI (PRD-FR-01…06).
 *
 * Kept OUT of the components — exactly like `components/projects/project-logic.ts`
 * — so the load-bearing, highest-risk logic is unit-testable under the existing
 * Node/Vitest harness with NO DOM environment:
 *
 *  - **SSE frame parsing + accumulation** (the highest-value target): splitting a
 *    byte stream into `event: … / data: …` frames across arbitrary chunk
 *    boundaries, decoding each into a typed domain event, and folding a run of
 *    `delta`s into accumulated text with terminal `done` / `error`.
 *  - **approval state → UI state** (locked / approved / edited-since-approval).
 *  - **section enumeration → per-section controls** (reuses the pure parser in
 *    `lib/prd/sections`, which has no `server-only` dependency).
 *  - **HTTP / error-frame → user-facing message** (esp. the 429 usage limit).
 *
 * Everything the persistence layer would pull in is `import type` only, so nothing
 * `server-only` is ever bundled into the client.
 */

import { parseSections } from "@/lib/prd/sections";
import type { PrdApprovalState } from "@/lib/prd/approval";

/* --- SSE framing -------------------------------------------------------- */

/** One raw Server-Sent-Events frame: its `event:` name and joined `data:` body. */
export interface SseFrame {
  readonly event: string;
  readonly data: string;
}

/**
 * Parse ONE already-delimited SSE frame (the text between two blank lines).
 *
 * Follows the EventStream field grammar: `field: value` lines, one optional space
 * after the colon stripped, `data` lines joined with `\n`, comment (`:`-leading)
 * and blank lines ignored, a bare `field` (no colon) treated as an empty value.
 * Returns `null` for a frame that carries no `data` field (e.g. a lone comment or
 * a keep-alive), which the caller drops.
 */
export function parseSseFrame(raw: string): SseFrame | null {
  let event = "message";
  const dataLines: string[] = [];

  for (const rawLine of raw.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return { event, data: dataLines.join("\n") };
}

/**
 * Drain every COMPLETE frame out of an accumulation buffer, returning the parsed
 * frames plus the unconsumed remainder.
 *
 * Frames are separated by a blank line (`\n\n`); a trailing fragment with no
 * terminating blank line is an INCOMPLETE frame and is returned in `rest` so the
 * caller can prepend the next network chunk to it. This is what makes the parser
 * correct across arbitrary chunk boundaries — a frame split mid-way is never
 * mis-parsed, it simply waits for the rest of its bytes.
 */
export function drainSseFrames(buffer: string): {
  frames: SseFrame[];
  rest: string;
} {
  // Normalize CRLF so a `\r\n\r\n` boundary splits the same as `\n\n`.
  const normalized = buffer.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n\n");
  // The last part has no terminating blank line yet — hold it back as remainder.
  const rest = parts.pop() ?? "";
  const frames: SseFrame[] = [];
  for (const part of parts) {
    const frame = parseSseFrame(part);
    if (frame) {
      frames.push(frame);
    }
  }
  return { frames, rest };
}

/* --- typed domain events ------------------------------------------------ */

/** A decoded stream event, discriminated on the SSE `event:` name (NF-02/NF-05). */
export type StreamEvent =
  | { readonly type: "delta"; readonly text: string }
  | { readonly type: "done"; readonly data: Record<string, unknown> }
  | {
      readonly type: "error";
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly status?: number;
    }
  | { readonly type: "unknown"; readonly event: string };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Decode a raw frame into a typed {@link StreamEvent}. Malformed JSON never throws
 * — it degrades to an `error` event so a corrupt frame surfaces to the user rather
 * than crashing the reader loop.
 */
export function decodeStreamEvent(frame: SseFrame): StreamEvent {
  let payload: unknown;
  try {
    payload = JSON.parse(frame.data);
  } catch {
    return {
      type: "error",
      code: "BAD_FRAME",
      message: "The server sent a malformed response.",
      retryable: false,
    };
  }
  const data = asRecord(payload);

  switch (frame.event) {
    case "delta":
      return {
        type: "delta",
        text: typeof data.text === "string" ? data.text : "",
      };
    case "done":
      return { type: "done", data };
    case "error":
      return {
        type: "error",
        code: typeof data.code === "string" ? data.code : "STREAM_ERROR",
        message:
          typeof data.message === "string" && data.message.length > 0
            ? data.message
            : "The generation failed. Please try again.",
        retryable: data.retryable === true,
        ...(typeof data.status === "number" ? { status: data.status } : {}),
      };
    default:
      return { type: "unknown", event: frame.event };
  }
}

/* --- streaming accumulation -------------------------------------------- */

/** The phase of an in-flight (or finished) stream. */
export type StreamPhase = "streaming" | "done" | "error";

/** Accumulated state of a single streamed generation. */
export interface StreamState {
  /** The text produced so far — the concatenation of every `delta`. */
  readonly text: string;
  readonly phase: StreamPhase;
  /** The `done` frame payload (turnId / version / missingSections / …), if any. */
  readonly done?: Record<string, unknown>;
  /** A user-facing error message, when `phase === "error"`. */
  readonly error?: string;
}

/** A fresh, empty streaming state. */
export const INITIAL_STREAM_STATE: StreamState = {
  text: "",
  phase: "streaming",
};

/**
 * Fold one decoded event into the streaming state. Pure and total: a `delta`
 * appends, `done` finalizes, `error` records the message (KEEPING the partial text
 * so the UI can still show what arrived before a drop), and unknown events pass
 * through untouched.
 */
export function reduceStreamEvent(
  state: StreamState,
  event: StreamEvent,
): StreamState {
  switch (event.type) {
    case "delta":
      return { ...state, text: state.text + event.text };
    case "done":
      return { ...state, phase: "done", done: event.data };
    case "error":
      return { ...state, phase: "error", error: event.message };
    case "unknown":
      return state;
  }
}

/**
 * Fold a sequence of raw network chunks into a final {@link StreamState},
 * exercising the full parse → decode → reduce path INCLUDING cross-chunk frame
 * buffering. This is the exact pipeline the client runs; the tests drive it with
 * deliberately awkward chunk splits.
 */
export function collectSseChunks(chunks: readonly string[]): StreamState {
  let state = INITIAL_STREAM_STATE;
  let buffer = "";
  for (const chunk of chunks) {
    buffer += chunk;
    const { frames, rest } = drainSseFrames(buffer);
    buffer = rest;
    for (const frame of frames) {
      state = reduceStreamEvent(state, decodeStreamEvent(frame));
    }
  }
  // Flush a final frame that arrived without a trailing blank line.
  const { frames } = drainSseFrames(buffer + "\n\n");
  for (const frame of frames) {
    state = reduceStreamEvent(state, decodeStreamEvent(frame));
  }
  return state;
}

/* --- HTTP / error messaging -------------------------------------------- */

/** The stable JSON error envelope every route returns before a stream opens. */
export interface ApiErrorEnvelope {
  readonly error?: { readonly message?: unknown; readonly code?: unknown };
}

/**
 * Turn a pre-stream HTTP failure (401 / 404 / 429 / 400 — a JSON body, not an SSE
 * frame) into a user-facing message. The server's own message is preferred (the
 * 429 usage-limit text is deliberately clear and quotes the cap), with a stable
 * fallback per status.
 */
export function httpErrorMessage(
  status: number,
  body: ApiErrorEnvelope | null,
): string {
  const serverMessage =
    body && body.error && typeof body.error.message === "string"
      ? body.error.message
      : undefined;
  if (serverMessage && serverMessage.length > 0) {
    return serverMessage;
  }
  if (status === 429) {
    return "You have reached your usage limit. Try again later.";
  }
  if (status === 401) {
    return "Your session has expired. Sign in again to continue.";
  }
  if (status === 404) {
    return "This project could not be found.";
  }
  return `Request failed (${status}).`;
}

/** True when a pre-stream failure is the usage-limit hard block (ADMIN-FR-02). */
export function isUsageLimit(
  status: number,
  body: ApiErrorEnvelope | null,
): boolean {
  return (
    status === 429 ||
    (!!body && !!body.error && body.error.code === "USAGE_LIMIT_EXCEEDED")
  );
}

/* --- per-section controls (PRD-FR-05) ----------------------------------- */

/** One regenerate control the document view renders, one per top-level section. */
export interface SectionControl {
  readonly number: number;
  readonly title: string;
  /** The verbatim heading line, for the control's accessible label. */
  readonly heading: string;
}

/**
 * Enumerate the top-level numbered sections of a PRD body into the controls the
 * viewer renders (PRD-FR-05). Reuses the byte-exact parser from
 * `lib/prd/sections` (pure — no `server-only`), so the UI and the server agree on
 * exactly what a "section" is. An unparseable / empty body yields `[]`.
 */
export function sectionControls(body: string): SectionControl[] {
  return parseSections(body).map((section) => ({
    number: section.number,
    title: section.title,
    heading: section.heading,
  }));
}

/* --- approval state → UI state (PRD-FR-06) ------------------------------ */

/** The four distinct approval situations the panel renders. */
export type ApprovalUiState =
  | "no-prd" // nothing to approve yet
  | "locked" // has a PRD, never approved — pipeline locked
  | "stale" // approved, but the PRD has since changed — re-approve to continue
  | "approved"; // the CURRENT version is approved — the next stage is unlocked

/** Everything the approval panel needs, derived from the raw approval state. */
export interface ApprovalView {
  readonly state: ApprovalUiState;
  /** Panel heading (TEXT — state is never conveyed by color alone, ACC-04). */
  readonly heading: string;
  /** A sentence explaining the state and what to do next. */
  readonly detail: string;
  /** Whether the Approve button is offered. */
  readonly canApprove: boolean;
  /** Whether the next pipeline stage is unlocked. */
  readonly nextStageUnlocked: boolean;
}

/**
 * Map the version-strict {@link PrdApprovalState} to the panel's UI state.
 *
 * Approval is a decision about a SPECIFIC version: editing or regenerating creates
 * version N+1, which re-locks the pipeline until re-approval. The three actionable
 * states the task calls for are `locked` (never approved), `approved` (current
 * version approved) and `stale` (approved an older version — approvedVersion !==
 * currentVersion), plus `no-prd` before anything has been generated.
 */
export function approvalView(
  approval: Pick<
    PrdApprovalState,
    "currentVersion" | "approvedVersion" | "approved"
  >,
): ApprovalView {
  const { currentVersion, approvedVersion, approved } = approval;

  if (currentVersion === null) {
    return {
      state: "no-prd",
      heading: "No PRD to approve yet",
      detail:
        "Generate the PRD from the conversation, then approve it to unlock the next stage.",
      canApprove: false,
      nextStageUnlocked: false,
    };
  }

  if (approved) {
    return {
      state: "approved",
      heading: "PRD approved",
      detail: `Version ${currentVersion} is approved. The next stage is unlocked.`,
      canApprove: false,
      nextStageUnlocked: true,
    };
  }

  if (approvedVersion !== null && approvedVersion !== currentVersion) {
    return {
      state: "stale",
      heading: "Edited since approval — re-approve to continue",
      detail: `You approved version ${approvedVersion}, but the current PRD is version ${currentVersion}. Approve it again to unlock the next stage.`,
      canApprove: true,
      nextStageUnlocked: false,
    };
  }

  return {
    state: "locked",
    heading: "Approval required",
    detail: `Version ${currentVersion} is not approved. The next stage is locked until you approve the PRD.`,
    canApprove: true,
    nextStageUnlocked: false,
  };
}

/* --- accessible announcements (ACC-03) ---------------------------------- */

/** Screen-reader announcement for a chat/generation stream's phase change. */
export function streamAnnouncement(
  what: "response" | "PRD" | "section",
  phase: StreamPhase,
): string {
  const subject =
    what === "response"
      ? "The assistant"
      : what === "PRD"
        ? "The PRD"
        : "The section";
  switch (phase) {
    case "streaming":
      return what === "response"
        ? "The assistant is responding…"
        : `${subject} is being generated…`;
    case "done":
      return what === "response"
        ? "Response complete."
        : `${subject} generation complete.`;
    case "error":
      return `${subject} generation failed.`;
  }
}

/** Screen-reader announcement when the approval state transitions (ACC-03). */
export function approvalAnnouncement(state: ApprovalUiState): string {
  switch (state) {
    case "approved":
      return "The PRD is approved. The next stage is unlocked.";
    case "stale":
      return "The PRD changed since approval. Re-approve it to continue.";
    case "locked":
      return "The PRD is not approved. The next stage is locked.";
    case "no-prd":
      return "There is no PRD to approve yet.";
  }
}

/**
 * The `missingSections` list a `done` frame may carry (generation drift, Open
 * Q#1). Returns a human sentence, or `null` when nothing is missing.
 */
export function missingSectionsMessage(
  done: Record<string, unknown> | undefined,
): string | null {
  const missing = done?.missingSections;
  if (!Array.isArray(missing) || missing.length === 0) {
    return null;
  }
  const numbers = missing.filter((n): n is number => typeof n === "number");
  if (numbers.length === 0) {
    return null;
  }
  const label = numbers.length === 1 ? "section" : "sections";
  return `The model did not emit ${label} ${numbers.join(", ")}. Regenerate ${
    numbers.length === 1 ? "it" : "them"
  } or edit the PRD to fill the gap.`;
}
