import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { SSE_HEADERS } from "@/lib/chat";
import { assertWithinLimit } from "@/lib/limits";
import {
  loadApprovedPrdBody,
  streamDecompositionGeneration,
} from "@/lib/pipeline";
import { assertPrdApproved } from "@/lib/prd";
import { assertOwnedProject } from "@/lib/projects/ownership";
import { parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Decompose an APPROVED PRD into a product vision + feature documents (PIPE-FR-01,
 * NF-02).
 *
 *   POST /api/projects/:id/decompose/generate
 *     -> 200 text/event-stream: `delta`* -> `done` | `error`
 *        done: { messageId, stopReason, usage, vision, features }
 *
 * This is a LONG generation (a vision + N feature docs), so it STREAMS — the same SSE
 * contract as PRD generation (NF-02: never a single blocking request).
 *
 * The gates run IN THIS ORDER, all before a single token is generated:
 *
 *   1. `requireUser()`         -> 401 when unauthenticated.
 *   2. `assertOwnedProject()`  -> 404 when the project is missing OR owned by someone else.
 *   3. `assertPrdApproved()`   -> 409 (PRD_NOT_APPROVED): decompose runs ONLY against an
 *      approved PRD — THE ENTRY GUARD (AP-01).
 *   4. `assertWithinLimit()`   -> 429, a HARD BLOCK before any Anthropic call.
 *
 * On completion the decomposition is PARSED and persisted as a NEW `vision` version +
 * one `feature` version per feature (append-only). A failed, aborted or unparseable
 * generation persists NOTHING.
 *
 * RUNTIME: `nodejs` — a long-lived SSE response needing the Node-only Prisma client and
 * `fs` skill loader; `force-dynamic` because it is per-user and per-project.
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

    // Owner-scoped (404) BEFORE the approval gate; approval (409) BEFORE limits; limits
    // (429) BEFORE any generation.
    await assertOwnedProject(user.id, projectId);
    await assertPrdApproved(user.id, projectId);
    await assertWithinLimit(user.id);

    // The approved PRD body is what the model decomposes.
    const prd = await loadApprovedPrdBody(user.id, projectId);

    const stream = streamDecompositionGeneration({
      user,
      projectId,
      prd,
      signal: req.signal,
    });

    return new NextResponse(stream, { headers: SSE_HEADERS });
  } catch (err) {
    return handleApiError(err);
  }
}
