import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import { prisma } from "@/lib/db";
import type { MessageRole as PrismaMessageRole } from "@/lib/generated/prisma/enums";
import type { MessageModel } from "@/lib/generated/prisma/models/Message";
import { assertOwnedProject } from "@/lib/projects/ownership";
import type { Project } from "@/lib/projects/repository";

import { CHAT_CONTENT_MAX, InvalidChatTurnError } from "./errors";

/**
 * Chat-thread persistence (PRD Chat, PRD-FR-01/02).
 *
 * A project's thread is the ordered list of turns that drives the
 * clarifying-question loop: each `POST /api/chat` appends ONE user turn, streams
 * ONE assistant turn, and the whole thread is replayed as the Messages API
 * `messages` array on the next request. The `forge-build-prd` skill is NOT stored
 * here — it is loaded verbatim from `lib/forge` as the `system` prompt, which is
 * what keeps the cached prefix byte-stable across turns.
 *
 * ## Per-user scoping (derived, like artifacts)
 *
 * Turns carry no `userId`. {@link startUserTurn} and {@link listTurns} resolve the
 * project through {@link assertOwnedProject} — scoped to the acting user — so a
 * caller can neither read nor post to a thread they do not own; it 404s exactly as
 * a missing project would. The two assistant-side writers take a `projectId` that
 * the CALLER has already resolved this way (the stream is mid-flight by then; the
 * ownership decision was made before a single token was generated).
 *
 * ## Stream recovery (feature §6 scenario #5)
 *
 * A dropped stream must not corrupt the thread. Three rules make that true:
 *
 *  1. **The assistant turn is written ONCE, at the end.** Nothing is written while
 *     tokens stream, so there is no half-written row to reconcile — a process that
 *     dies mid-stream simply leaves no assistant turn at all.
 *  2. **A dropped stream's partial text is written `complete: false`**
 *     ({@link recordPartialAssistantTurn}) and is NEVER replayed into the model's
 *     context ({@link toMessageParams} keeps only complete turns). It exists so the
 *     UI can show what arrived before the drop — it cannot poison the conversation.
 *  3. **The next turn prunes it** ({@link startUserTurn}) — the retry REPLACES the
 *     partial rather than stacking on it. Combined with the optional
 *     `clientTurnId` idempotency key (a retried turn reuses its user row instead of
 *     appending a duplicate), retrying a dropped turn is safe and leaves exactly one
 *     user turn and at most one assistant turn.
 */

/** A chat turn row as returned by Prisma (source of truth for the shape). */
export type ChatTurn = MessageModel;

/** The two roles a turn can have. */
export const MESSAGE_ROLES = ["user", "assistant"] as const;

export type MessageRole = (typeof MESSAGE_ROLES)[number];

// Compile-time guard: this union and Prisma's generated enum must stay identical.
type _AssertLocalIsPrisma = MessageRole extends PrismaMessageRole
  ? true
  : never;
type _AssertPrismaIsLocal = PrismaMessageRole extends MessageRole
  ? true
  : never;
const _roleEnumsMatch: [_AssertLocalIsPrisma, _AssertPrismaIsLocal] = [
  true,
  true,
];
void _roleEnumsMatch;

export { CHAT_CONTENT_MAX, InvalidChatTurnError };

/**
 * Chronological order for a thread. `createdAt` is the ordering key; `id` breaks
 * ties — Message ids are uuid v7 (time-ordered), so two turns written inside the
 * same millisecond still come back in the order they were written.
 */
const CHRONOLOGICAL = [
  { createdAt: "asc" as const },
  { id: "asc" as const },
] satisfies { createdAt?: "asc"; id?: "asc" }[];

/** Validate a turn's text: a non-empty string, bounded. */
export function parseTurnContent(value: unknown): string {
  if (typeof value !== "string") {
    throw new InvalidChatTurnError("`content` must be a string.");
  }
  const content = value.trim();
  if (content.length === 0) {
    throw new InvalidChatTurnError("`content` must not be empty.");
  }
  if (content.length > CHAT_CONTENT_MAX) {
    throw new InvalidChatTurnError(
      `\`content\` must be at most ${CHAT_CONTENT_MAX} characters.`,
    );
  }
  return content;
}

/**
 * The full thread of a project the acting user owns, oldest first — INCLUDING any
 * incomplete turn, so the UI can render "this stream dropped, here is what
 * arrived". The model never sees incomplete turns (see {@link toMessageParams}).
 *
 * @throws ProjectNotFoundError (404) when the project is missing or not owned.
 */
export async function listTurns(
  userId: string,
  projectId: string,
): Promise<ChatTurn[]> {
  await assertOwnedProject(userId, projectId);
  return prisma.message.findMany({
    where: { projectId },
    orderBy: CHRONOLOGICAL,
  });
}

/**
 * Project the persisted thread onto the Messages API `messages` array.
 *
 * Only COMPLETE turns are included: the partial remains of a dropped stream are
 * never fed back to the model, so a dropped stream cannot corrupt the next turn's
 * context. Empty bodies are dropped too (the API rejects empty text blocks).
 */
export function toMessageParams(
  turns: readonly ChatTurn[],
): Anthropic.Messages.MessageParam[] {
  return turns
    .filter((turn) => turn.complete && turn.content.length > 0)
    .map((turn) => ({ role: turn.role, content: turn.content }));
}

/** Input to {@link startUserTurn}. */
export interface StartUserTurnInput {
  /** Acting user — the project is resolved scoped to them (404 otherwise). */
  readonly userId: string;
  readonly projectId: string;
  /** The user's message for this turn. */
  readonly content: string;
  /**
   * Optional browser-supplied idempotency key (a UUID). Retrying a dropped turn
   * with the SAME key reuses the existing user turn instead of appending a
   * duplicate one — the retry re-runs the turn rather than adding to the thread.
   */
  readonly clientTurnId?: string | undefined;
}

/** The state a caller needs to start streaming a turn. */
export interface StartedTurn {
  readonly project: Project;
  /** The (new or reused) user turn this request appended. */
  readonly userTurn: ChatTurn;
  /**
   * The COMPLETE thread, chronological, ending with `userTurn` — exactly what
   * gets replayed as the Messages API `messages` array.
   */
  readonly history: ChatTurn[];
}

/**
 * Append the user's turn and return the conversation to send to Claude.
 *
 * One transaction does three things, so a retry can never corrupt the thread:
 *  1. PRUNE any incomplete assistant turn (the residue of a dropped stream) —
 *     the new turn replaces it.
 *  2. REUSE the user turn when `clientTurnId` matches one already in the thread
 *     (a retry of the same turn), dropping anything written after it — so a retry
 *     re-runs the turn instead of duplicating it. Otherwise INSERT a new user turn.
 *  3. Read back the complete thread in chronological order.
 *
 * @throws ProjectNotFoundError (404) when the project is missing or not owned.
 * @throws InvalidChatTurnError (400) when `content` is unusable.
 */
export async function startUserTurn(
  input: StartUserTurnInput,
): Promise<StartedTurn> {
  const { userId, projectId, clientTurnId } = input;
  const content = parseTurnContent(input.content);
  const project = await assertOwnedProject(userId, projectId);

  return prisma.$transaction(async (tx) => {
    // 1. A dropped stream's partial is a UI artifact, not conversation: the next
    //    turn replaces it.
    await tx.message.deleteMany({ where: { projectId, complete: false } });

    // 2. Idempotent retry: same clientTurnId -> same user turn.
    const existing = clientTurnId
      ? await tx.message.findFirst({
          where: { projectId, clientTurnId, role: "user" },
        })
      : null;

    let userTurn: ChatTurn;
    if (existing) {
      // Anything written after it belongs to the attempt that failed — drop it so
      // the retry re-runs this turn rather than stacking a second answer onto it.
      await tx.message.deleteMany({
        where: { projectId, createdAt: { gt: existing.createdAt } },
      });
      userTurn = existing;
    } else {
      userTurn = await tx.message.create({
        data: {
          projectId,
          role: "user",
          content,
          complete: true,
          clientTurnId: clientTurnId ?? null,
        },
      });
    }

    // 3. The conversation to replay (complete turns only, oldest first).
    const history = await tx.message.findMany({
      where: { projectId, complete: true },
      orderBy: CHRONOLOGICAL,
    });

    return { project, userTurn, history };
  });
}

/**
 * Persist the assistant's turn after the stream COMPLETED — a single INSERT, so a
 * stream that never completes leaves no assistant turn behind at all.
 *
 * Ownership was resolved by {@link startUserTurn} before the generation started;
 * `projectId` here is that already-owner-scoped project.
 */
export async function completeAssistantTurn(
  projectId: string,
  content: string,
): Promise<ChatTurn> {
  return prisma.message.create({
    data: { projectId, role: "assistant", content, complete: true },
  });
}

/**
 * Persist what a DROPPED or FAILED stream managed to produce, flagged
 * `complete: false`.
 *
 * This row is deliberately inert: it is excluded from the prompt
 * ({@link toMessageParams}) and pruned by the next turn ({@link startUserTurn}), so
 * it can neither corrupt the model's context nor survive as a duplicate. It exists
 * only so the UI can show the user what arrived before the drop. Nothing is written
 * when no text arrived — an empty partial is not worth a row.
 *
 * Returns `null` when there was nothing to record.
 */
export async function recordPartialAssistantTurn(
  projectId: string,
  content: string,
): Promise<ChatTurn | null> {
  if (content.length === 0) {
    return null;
  }
  return prisma.message.create({
    data: { projectId, role: "assistant", content, complete: false },
  });
}
