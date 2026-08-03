import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import {
  classifyAnthropicError,
  streamMessage,
  type MessageRequest,
} from "@/lib/anthropic";
import { listTurns, type ChatTurn } from "@/lib/chat";
import {
  getCurrentArtifact,
  saveArtifact,
  type Artifact,
} from "@/lib/projects/artifacts";
import { assertOwnedProject } from "@/lib/projects/ownership";
import type { ActingUser } from "@/lib/usage";
import { meterAnthropicUsage } from "@/lib/usage";

import { InvalidPrdError, PrdNotFoundError } from "./errors";
import {
  PRD_GENERATE_KIND,
  PRD_SECTION_KIND,
  buildPrdGenerationRequest,
  buildSectionRegenerateRequest,
} from "./prompt";
import {
  missingSectionNumbers,
  requireSection,
  spliceSection,
  type PrdSection,
} from "./sections";

/**
 * PRD generation & section regeneration (PRD-FR-03/05, NF-02).
 *
 * Both are LONG generations, so both STREAM (NF-02: never a single blocking request)
 * over the same SSE contract as the chat turn (`create-streaming-route`):
 *
 * | event   | data                                                              |
 * |---------|-------------------------------------------------------------------|
 * | `delta` | `{ text }` — one text delta, as it arrives                         |
 * | `done`  | `{ messageId, stopReason, usage, artifactId, version, … }`         |
 * | `error` | `{ code, message, retryable }` — typed (NF-05)                     |
 *
 * ## The artifact is written ONCE, only on success
 *
 * Same discipline as Phase 1's single-write assistant turn: nothing is persisted while
 * tokens stream. `saveArtifact` runs only after the stream reaches a final message, so
 * an aborted, dropped or failed generation persists NO artifact version — the current
 * PRD is exactly what it was before. (There is no "partial artifact" analogue of the
 * partial chat turn: a half-written PRD is not a document, and the deltas the client
 * already received are enough for it to show what arrived.)
 *
 * ## Metering
 *
 * `meterAnthropicUsage` runs on a COMPLETED generation, before the save — the tokens
 * were spent whether or not the write that follows succeeds, and a user must not be
 * able to escape metering by making persistence fail.
 *
 * Ownership (404) and the usage limit (429) are gates the ROUTE runs before any of
 * this — before a single token is generated, exactly as `POST /api/chat` does.
 */

/** Everything the caller needs to open a generation stream. */
interface GenerationStreamInput {
  /** The acting user — usage is metered to them. */
  readonly user: ActingUser;
  /** The Messages request (verbatim skill as cached `system`). */
  readonly request: MessageRequest;
  /** `usage.kind` label for this generation. */
  readonly usageKind: string;
  /** Persist the completed text; its result is merged into the `done` frame. */
  readonly persist: (text: string) => Promise<Record<string, unknown>>;
  /** The request's abort signal — aborts the generation when the client leaves. */
  readonly signal?: AbortSignal | undefined;
}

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
 * Stream one generation to the browser as SSE, metering and persisting it when — and
 * only when — it completes.
 */
function streamGeneration(
  input: GenerationStreamInput,
): ReadableStream<Uint8Array> {
  const { user, request, usageKind, persist, signal } = input;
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

        // Metered first: the tokens are spent regardless of what the write below
        // does. Only a COMPLETED generation gets here.
        const metered = await meterAnthropicUsage(user, message, {
          model: message.model,
          kind: usageKind,
          requestId: message.id,
        });

        // ONE write, at the end. An aborted/failed generation never reaches this.
        const persisted = await persist(content);

        send("done", {
          messageId: message.id,
          stopReason: message.stop_reason,
          usage: { totalTokens: metered.totalTokens },
          ...persisted,
        });
      } catch (err) {
        // Nothing was persisted, so the project's current PRD is untouched.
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

/** Input to {@link streamPrdGeneration}. */
export interface StreamPrdGenerationInput {
  readonly user: ActingUser;
  /** Already owner-scoped by the route. */
  readonly projectId: string;
  /** The project's chat thread — the clarifying conversation to build the PRD from. */
  readonly history: readonly ChatTurn[];
  readonly signal?: AbortSignal | undefined;
}

/**
 * Load the clarifying conversation a generation will be built from (owner-scoped).
 * Separate from the stream so a 404 is a proper status code, not an SSE frame.
 */
export async function loadPrdConversation(
  userId: string,
  projectId: string,
): Promise<ChatTurn[]> {
  return listTurns(userId, projectId);
}

/**
 * Generate the full PRD from the clarifying conversation and persist it as a NEW
 * artifact version (PRD-FR-03). Streams the document as it is produced (NF-02).
 *
 * `done` carries `{ artifactId, version, missingSections }` — `missingSections` lists
 * any of the 21 top-level sections the model did not emit, so shape drift (feature
 * Open Q#1) is visible rather than silent.
 *
 * @throws InvalidPrdError (400) when the thread is empty — thrown BEFORE the stream
 *   opens, so it surfaces as a status code.
 */
export function streamPrdGeneration(
  input: StreamPrdGenerationInput,
): ReadableStream<Uint8Array> {
  const { user, projectId, history, signal } = input;
  const request = buildPrdGenerationRequest(history);

  return streamGeneration({
    user,
    request,
    usageKind: PRD_GENERATE_KIND,
    signal,
    persist: async (body) => {
      if (body.trim().length === 0) {
        throw new InvalidPrdError("The generated PRD was empty.");
      }
      const artifact = await saveArtifact(user.id, projectId, {
        kind: "prd",
        name: "prd",
        body,
      });
      return {
        artifactId: artifact.id,
        version: artifact.version,
        missingSections: missingSectionNumbers(body),
      };
    },
  });
}

/** The current PRD plus the section a regeneration targets. */
export interface SectionRegenerationTarget {
  readonly artifact: Artifact;
  readonly section: PrdSection;
}

/**
 * Resolve the section a regeneration will rewrite, BEFORE the stream opens — so "no
 * PRD yet" (404) and "no such section" (404) are proper status codes rather than SSE
 * error frames.
 *
 * @throws ProjectNotFoundError (404) — not owned.
 * @throws PrdNotFoundError (404) — the project has no PRD.
 * @throws PrdSectionNotFoundError (404) — the PRD has no such section.
 */
export async function resolveSectionTarget(
  userId: string,
  projectId: string,
  sectionNumber: number,
): Promise<SectionRegenerationTarget> {
  await assertOwnedProject(userId, projectId);
  const artifact = await getCurrentArtifact(userId, projectId, "prd", "prd");
  if (!artifact) {
    throw new PrdNotFoundError();
  }
  return {
    artifact,
    section: requireSection(artifact.body, sectionNumber),
  };
}

/** Input to {@link streamPrdSectionRegeneration}. */
export interface StreamSectionRegenerationInput {
  readonly user: ActingUser;
  readonly projectId: string;
  /** From {@link resolveSectionTarget} — the PRD version being rewritten. */
  readonly target: SectionRegenerationTarget;
  /** Optional user steer for this section. */
  readonly instruction?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Regenerate ONE top-level numbered section and save the result as a new PRD version
 * (PRD-FR-05, feature Open Q#3). Streams the section as it is produced.
 *
 * The model returns only the section; {@link spliceSection} writes it back into the
 * stored document by byte range, so EVERY OTHER SECTION IS BYTE-IDENTICAL (§6
 * scenario #3). The splice happens against the version we read in
 * {@link resolveSectionTarget}, so a concurrent edit cannot be silently overwritten
 * by a half-stale document — the save appends a new version either way, and the prior
 * one is retained.
 */
export function streamPrdSectionRegeneration(
  input: StreamSectionRegenerationInput,
): ReadableStream<Uint8Array> {
  const { user, projectId, target, instruction, signal } = input;
  const { artifact, section } = target;

  return streamGeneration({
    user,
    request: buildSectionRegenerateRequest({
      prd: artifact.body,
      section,
      instruction,
    }),
    usageKind: PRD_SECTION_KIND,
    signal,
    persist: async (text) => {
      // Throws InvalidPrdError if the model returned nothing usable — no version is
      // written in that case, so the PRD is left exactly as it was.
      const body = spliceSection(artifact.body, section.number, text);
      const saved = await saveArtifact(user.id, projectId, {
        kind: "prd",
        name: "prd",
        body,
      });
      return {
        artifactId: saved.id,
        version: saved.version,
        section: section.number,
        fromVersion: artifact.version,
      };
    },
  });
}
