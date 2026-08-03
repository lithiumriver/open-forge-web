import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import { classifyAnthropicError, streamMessage } from "@/lib/anthropic";
import { PrdNotFoundError } from "@/lib/prd/errors";
import { getCurrentArtifact, saveArtifact } from "@/lib/projects/artifacts";
import type { ActingUser } from "@/lib/usage";
import { meterAnthropicUsage } from "@/lib/usage";

import { parseDecomposition } from "./parse";
import { DECOMPOSE_GENERATE_KIND, buildDecompositionRequest } from "./prompt";

/**
 * Decomposition generation (PIPE-FR-01, NF-02).
 *
 * This is a LONG generation (a product vision + N feature documents), so it STREAMS —
 * the same SSE contract and single-write discipline as `lib/prd/generate.ts`, mirrored
 * here for decomposition (the streaming plumbing, SDK client, skill loader, metering
 * and persistence are all REUSED, not rebuilt):
 *
 * | event   | data                                                              |
 * |---------|-------------------------------------------------------------------|
 * | `delta` | `{ text }` — one text delta, as it arrives                         |
 * | `done`  | `{ messageId, stopReason, usage, vision, features }`               |
 * | `error` | `{ code, message, retryable }` — typed (NF-05)                     |
 *
 * ## The artifacts are written ONCE, only on success
 *
 * Nothing is persisted while tokens stream. Only after the stream reaches a final
 * message is the text PARSED (`./parse.ts`) — and only if that yields a vision + at
 * least one feature are the artifacts saved. An aborted, dropped or failed generation
 * persists NOTHING; a malformed generation that cannot be parsed throws
 * `InvalidDecompositionError` (a typed `error` frame) and likewise persists nothing.
 *
 * ## Metering
 *
 * `meterAnthropicUsage` runs on a COMPLETED generation, before the parse/save — the
 * tokens were spent whether or not the persistence that follows succeeds.
 *
 * Ownership (404), the approval gate (`assertPrdApproved`, 409) and the usage limit
 * (429) are gates the ROUTE runs before any of this — before a single token is
 * generated, exactly as `POST /api/projects/:id/prd/generate` does.
 */

/** Concatenate the text blocks of a final message (thinking blocks excluded). */
function textOf(message: Anthropic.Messages.Message): string {
  return message.content
    .filter(
      (block): block is Anthropic.Messages.TextBlock => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

/** Input to {@link streamDecompositionGeneration}. */
export interface StreamDecompositionInput {
  /** The acting user — usage is metered to them. */
  readonly user: ActingUser;
  /** The project whose decomposition this is (already owner-scoped by the route). */
  readonly projectId: string;
  /** The APPROVED PRD body to decompose. */
  readonly prd: string;
  /** The request's abort signal — aborts the generation when the client leaves. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Load the APPROVED PRD's body to decompose. The route has already asserted the PRD
 * is approved (`assertPrdApproved`), so a missing artifact here is an invariant break
 * rather than the normal "not approved" path.
 *
 * @throws PrdNotFoundError (404) when the project unexpectedly has no PRD.
 */
export async function loadApprovedPrdBody(
  userId: string,
  projectId: string,
): Promise<string> {
  const artifact = await getCurrentArtifact(userId, projectId, "prd", "prd");
  if (!artifact) {
    throw new PrdNotFoundError();
  }
  return artifact.body;
}

/**
 * Generate the decomposition and persist it as a NEW `vision` version + one `feature`
 * version per feature (PIPE-FR-01). Streams the documents as they are produced
 * (NF-02). `done` carries the persisted vision + features (ids/versions/slugs).
 */
export function streamDecompositionGeneration(
  input: StreamDecompositionInput,
): ReadableStream<Uint8Array> {
  const { user, projectId, prd, signal } = input;
  const request = buildDecompositionRequest(prd);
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
          open = false;
        }
      };

      let partial = "";
      const abortUpstream = (): void => stream?.abort();
      signal?.addEventListener("abort", abortUpstream, { once: true });

      try {
        stream = streamMessage(request);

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
        const content = textOf(message) || partial;

        // Metered first: the tokens are spent regardless of what the parse/save below
        // do. Only a COMPLETED generation gets here.
        const metered = await meterAnthropicUsage(user, message, {
          model: message.model,
          kind: DECOMPOSE_GENERATE_KIND,
          requestId: message.id,
        });

        // Parse BEFORE any write: a malformed generation throws here and persists
        // nothing. Only a vision + >=1 feature reach `saveArtifact`.
        const decomposition = parseDecomposition(content);

        const visionArtifact = await saveArtifact(user.id, projectId, {
          kind: "vision",
          name: "product-vision",
          body: decomposition.vision,
        });

        const features: Array<{
          slug: string;
          title: string;
          artifactId: string;
          version: number;
        }> = [];
        for (const feature of decomposition.features) {
          const saved = await saveArtifact(user.id, projectId, {
            kind: "feature",
            name: feature.slug,
            body: feature.body,
          });
          features.push({
            slug: feature.slug,
            title: feature.title,
            artifactId: saved.id,
            version: saved.version,
          });
        }

        send("done", {
          messageId: message.id,
          stopReason: message.stop_reason,
          usage: { totalTokens: metered.totalTokens },
          vision: {
            artifactId: visionArtifact.id,
            version: visionArtifact.version,
            title: decomposition.visionTitle,
          },
          features,
        });
      } catch (err) {
        // Nothing was persisted on the failing paths, so the project's current
        // decomposition (if any) is untouched.
        if (signal?.aborted) {
          return; // the client left; there is no one to send an error to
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

    cancel() {
      stream?.abort();
    },
  });
}
