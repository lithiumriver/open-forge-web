import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import { classifyAnthropicError, streamMessage } from "@/lib/anthropic";
import type { ActingUser } from "@/lib/usage";
import { meterAnthropicUsage } from "@/lib/usage";

import type { ChatTurn } from "./messages";
import { completeAssistantTurn, recordPartialAssistantTurn } from "./messages";
import { buildChatRequest, CHAT_USAGE_KIND } from "./prompt";

/**
 * The streaming half of a chat turn (NF-02: long generations stream; never a
 * single blocking request).
 *
 * Tokens are pushed to the browser as Server-Sent Events as Claude produces them
 * (`create-streaming-route` skill), and the assistant's turn is persisted + metered
 * when — and only when — the stream reaches a final message.
 *
 * ## SSE frames
 *
 * | event   | data                                              |
 * |---------|---------------------------------------------------|
 * | `delta` | `{ text }` — one text delta, as it arrives         |
 * | `done`  | `{ turnId, messageId, stopReason, usage }`         |
 * | `error` | `{ code, message, retryable }` — typed (NF-05)     |
 *
 * Errors raised BEFORE the stream opens (401 / 404 / 429 / 400) are ordinary JSON
 * responses with the right status — the route handles those. Once the response
 * headers are on the wire a status code is no longer available, so a failure
 * mid-stream (an Anthropic 429/5xx that outlived the SDK's retries) surfaces as a
 * typed `error` FRAME instead. Both paths carry the same stable codes.
 *
 * ## Dropped streams (feature §6 scenario #5)
 *
 * The assistant turn is a SINGLE write at the end of a successful stream, so an
 * abort or failure can never leave a half-written or duplicate turn. When the client
 * disconnects, `request.signal` aborts, the Anthropic stream is aborted with it (no
 * tokens are generated into the void), and whatever text had arrived is written
 * `complete: false` — a row the model never sees and the next turn prunes. Usage is
 * metered only on a COMPLETED generation.
 */

/** Input to {@link streamChatTurn}. */
export interface StreamChatTurnInput {
  /** The acting user — usage is metered to them. */
  readonly user: ActingUser;
  /** The project whose thread this turn belongs to (already owner-scoped). */
  readonly projectId: string;
  /** The complete thread to replay, ending with the new user turn. */
  readonly history: readonly ChatTurn[];
  /** The request's abort signal — aborts the generation when the client leaves. */
  readonly signal?: AbortSignal;
}

/** SSE headers. `no-transform` stops proxies buffering the token stream. */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  // Some reverse proxies (nginx) buffer responses unless told not to.
  "X-Accel-Buffering": "no",
};

/** Concatenate the text blocks of a final message (thinking blocks excluded). */
function textOf(message: Anthropic.Messages.Message): string {
  return message.content
    .filter(
      (block): block is Anthropic.Messages.TextBlock => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

/**
 * Stream one chat turn to the browser as SSE, persisting and metering the
 * assistant's turn on completion.
 */
export function streamChatTurn(
  input: StreamChatTurnInput,
): ReadableStream<Uint8Array> {
  const { user, projectId, history, signal } = input;
  const encoder = new TextEncoder();

  let stream: ReturnType<typeof streamMessage> | undefined;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: string, data: unknown): void => {
        if (!open) {
          return;
        }
        try {
          controller.enqueue(
            encoder.encode(
              `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            ),
          );
        } catch {
          // The client is gone; the abort path below does the cleanup.
          open = false;
        }
      };

      // Accumulated so a dropped stream can still show the user what arrived.
      let partial = "";
      const abortUpstream = (): void => stream?.abort();
      signal?.addEventListener("abort", abortUpstream, { once: true });

      try {
        stream = streamMessage(buildChatRequest(history));

        for await (const event of stream) {
          if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta"
          ) {
            partial += event.delta.text;
            send("delta", { text: event.delta.text });
          }
        }

        const message = await stream.finalMessage();
        // The final message is authoritative; the accumulated deltas are the
        // fallback (they are the same text).
        const content = textOf(message) || partial;

        // ONE write, only now that the generation completed.
        const turn = await completeAssistantTurn(projectId, content);
        // Chat tokens are metered per user (ADMIN-FR-02) — after a COMPLETED
        // generation, from the final message's own usage.
        const metered = await meterAnthropicUsage(user, message, {
          model: message.model,
          kind: CHAT_USAGE_KIND,
          requestId: message.id,
        });

        send("done", {
          turnId: turn.id,
          messageId: message.id,
          stopReason: message.stop_reason,
          usage: { totalTokens: metered.totalTokens },
        });
      } catch (err) {
        // Nothing complete was written, so the thread is still well-formed. Keep
        // the partial (inert: never replayed, pruned by the next turn) so the UI
        // can show what arrived; meter nothing — the generation did not complete.
        await recordPartialAssistantTurn(projectId, partial).catch(() => null);

        if (signal?.aborted) {
          // The client left mid-stream. There is no one to send an error to.
          return;
        }
        const failure = classifyAnthropicError(err);
        send("error", {
          code: failure.kind,
          message: failure.message,
          retryable: failure.retryable,
          ...(failure.status === undefined ? {} : { status: failure.status }),
        });
      } finally {
        signal?.removeEventListener("abort", abortUpstream);
        open = false;
        try {
          controller.close();
        } catch {
          // Already closed (client gone) — nothing to do.
        }
      }
    },

    // The consumer went away (browser closed the EventSource): stop generating.
    cancel() {
      stream?.abort();
    },
  });
}
