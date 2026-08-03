"use client";

import {
  decodeStreamEvent,
  drainSseFrames,
  httpErrorMessage,
  type ApiErrorEnvelope,
  type StreamEvent,
} from "./prd-chat-logic";

/**
 * Client-side driver that POSTs to one of the SSE routes and pushes decoded
 * {@link StreamEvent}s to a handler as the tokens arrive (PRD-FR-01/03/05, NF-02).
 *
 * The pure parsing/decoding lives in `prd-chat-logic.ts` (unit-tested with no DOM);
 * this module is the thin, browser-only shell that owns the `fetch` + `getReader()`
 * loop and the UTF-8 boundary-safe `TextDecoder`.
 *
 * A pre-stream failure (401 / 404 / 429 / 400) comes back as an ordinary JSON body
 * with the right status — NOT an SSE frame — so it is translated into a synthetic
 * `error` event carrying the server's message (the 429 usage-limit text especially).
 * An aborted stream (the caller's `AbortSignal` fired, e.g. the user navigated away)
 * rejects `fetch`/`read` with an `AbortError`, which is swallowed here: the server
 * already guarantees thread integrity, so a dropped stream just stops quietly.
 */
export async function postSseStream(
  url: string,
  body: unknown,
  onEvent: (event: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (isAbort(err)) {
      return;
    }
    onEvent({
      type: "error",
      code: "NETWORK",
      message: "Network error — please try again.",
      retryable: true,
    });
    return;
  }

  if (!res.ok || !res.body) {
    const json = (await res
      .json()
      .catch(() => null)) as ApiErrorEnvelope | null;
    onEvent({
      type: "error",
      code:
        json && json.error && typeof json.error.code === "string"
          ? json.error.code
          : "HTTP_ERROR",
      message: httpErrorMessage(res.status, json),
      retryable: res.status >= 500,
      status: res.status,
    });
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const { frames, rest } = drainSseFrames(buffer);
      buffer = rest;
      for (const frame of frames) {
        onEvent(decodeStreamEvent(frame));
      }
    }
    // Flush any trailing frame the server did not terminate with a blank line.
    buffer += decoder.decode();
    const { frames } = drainSseFrames(buffer + "\n\n");
    for (const frame of frames) {
      onEvent(decodeStreamEvent(frame));
    }
  } catch (err) {
    if (isAbort(err)) {
      return;
    }
    onEvent({
      type: "error",
      code: "STREAM",
      message: "The connection was interrupted. Please try again.",
      retryable: true,
    });
  }
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}
