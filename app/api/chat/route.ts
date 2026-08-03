import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { SSE_HEADERS, startUserTurn, streamChatTurn } from "@/lib/chat";
import { parseChatBody } from "@/lib/chat/validation";
import { assertWithinLimit } from "@/lib/limits";
import { assertOwnedProject } from "@/lib/projects/ownership";
import { requireUser } from "@/lib/session";

/**
 * PRD Chat — one streaming conversation turn (PRD-FR-01/02, NF-02).
 *
 *   POST /api/chat
 *     body: { projectId: string, content: string, clientTurnId?: string }
 *     -> 200 text/event-stream: `delta`* -> `done` | `error`
 *
 * The gates run IN THIS ORDER, all of them before a single token is generated:
 *
 *   1. `requireUser()`        -> 401 when unauthenticated.
 *   2. `assertOwnedProject()` -> 404 when the project is missing OR owned by
 *      someone else (indistinguishable by design — a foreign thread is never
 *      leaked, and it 404s before the user's usage is even looked at).
 *   3. `assertWithinLimit()`  -> 429 with a clear message when the user is at/over
 *      their cap. A HARD BLOCK: it throws BEFORE the user turn is persisted and
 *      before any Anthropic call is made, so an over-limit user cannot spend a
 *      token or leave a dangling turn in the thread.
 *
 * Only then is the user turn appended and the generation started. The system prompt
 * is the `forge-build-prd` skill VERBATIM (prompt-cached — see `lib/chat/prompt.ts`)
 * and the conversation is the project's persisted thread, so the clarifying-question
 * loop is driven by the skill's own stopping heuristic (feature Open Q#2) rather
 * than by a quota of ours. Each POST is one turn appended to the thread.
 *
 * RUNTIME: `nodejs` — this is a long-lived SSE response on a container host, not a
 * short serverless invocation; it also needs the Node-only Prisma + `fs` skill
 * loader. `force-dynamic` because every turn is per-user and per-project.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser();
    const { projectId, content, clientTurnId } = await parseChatBody(req);

    // Owner-scoped (404) BEFORE limits, and limits (429) BEFORE any generation.
    await assertOwnedProject(user.id, projectId);
    await assertWithinLimit(user.id);

    const { history } = await startUserTurn({
      userId: user.id,
      projectId,
      content,
      clientTurnId,
    });

    return new NextResponse(
      streamChatTurn({ user, projectId, history, signal: req.signal }),
      { headers: SSE_HEADERS },
    );
  } catch (err) {
    // Everything above happens before the response headers are sent, so failures
    // here are proper status codes (401/404/429/400) via the shared envelope.
    return handleApiError(err);
  }
}
