import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { SSE_HEADERS } from "@/lib/chat";
import { assertWithinLimit } from "@/lib/limits";
import { loadPrdConversation, streamPrdGeneration } from "@/lib/prd";
import { assertOwnedProject } from "@/lib/projects/ownership";
import { parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Generate the PRD from the clarifying conversation (PRD-FR-03, NF-02).
 *
 *   POST /api/projects/:id/prd/generate
 *     -> 200 text/event-stream: `delta`* -> `done` | `error`
 *        done: { messageId, stopReason, usage, artifactId, version, missingSections }
 *
 * This is a LONG generation (a 21-section document), so it STREAMS — the same SSE
 * contract as `POST /api/chat` (NF-02: never a single blocking request).
 *
 * The gates run IN THIS ORDER, all of them before a single token is generated — the
 * same discipline as the chat route:
 *
 *   1. `requireUser()`        -> 401 when unauthenticated.
 *   2. `assertOwnedProject()` -> 404 when the project is missing OR owned by someone
 *      else (indistinguishable by design).
 *   3. `assertWithinLimit()`  -> 429, a HARD BLOCK: it throws BEFORE any Anthropic
 *      call, so an over-limit user cannot spend a token.
 *
 * On completion the document is persisted as a NEW `prd` artifact version (append-only
 * — prior versions retained) and the tokens are metered. A failed or aborted generation
 * persists NOTHING: the project's current PRD is exactly what it was.
 *
 * RUNTIME: `nodejs` — a long-lived SSE response that also needs the Node-only Prisma
 * client and `fs` skill loader; `force-dynamic` because it is per-user and per-project.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const user = await requireUser();
    const projectId = parseProjectId((await ctx.params).id);

    // Owner-scoped (404) BEFORE limits, and limits (429) BEFORE any generation.
    await assertOwnedProject(user.id, projectId);
    await assertWithinLimit(user.id);

    const history = await loadPrdConversation(user.id, projectId);

    // Throws InvalidPrdError (400) on an empty thread — before the stream opens, so it
    // is a proper status code rather than an SSE error frame.
    const stream = streamPrdGeneration({
      user,
      projectId,
      history,
      signal: req.signal,
    });

    return new NextResponse(stream, { headers: SSE_HEADERS });
  } catch (err) {
    return handleApiError(err);
  }
}
