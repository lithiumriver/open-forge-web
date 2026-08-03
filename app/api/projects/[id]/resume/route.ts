import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { resumeProject } from "@/lib/projects/resume";
import { parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Resume a project from its LAST CHECKPOINT (Projects & State Phase 2,
 * PROJ-FR-02 / PROJ-US-01, Acceptance §7 #2).
 *
 *   GET /api/projects/:id/resume
 *     -> { project, status, errorMessage, artifacts, nextStatuses }
 *
 * One round trip returns everything needed to restore the workspace where the
 * user left it — the persisted lifecycle `status` (the checkpoint itself), the
 * pending error overlay if a step failed, the CURRENT version of every artifact
 * generated so far, and the legal next transitions read from the state machine.
 * Reloading in a new session (or on another machine) therefore lands on exactly
 * the same step.
 *
 * Auth/scoping: `requireUser()`; the project is resolved with a `userId`
 * predicate, so resuming a project you do not own is a 404.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const projectId = parseProjectId((await ctx.params).id);
    const checkpoint = await resumeProject(user.id, projectId);
    return NextResponse.json(checkpoint);
  } catch (err) {
    return handleApiError(err);
  }
}
