import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { approvePrd } from "@/lib/prd";
import { parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * THE APPROVAL CHECKPOINT (PRD-FR-06 / AP-01).
 *
 *   POST /api/projects/:id/prd/approve -> 200 { project, artifact, approval }
 *
 * Explicit and user-initiated: nothing auto-approves, and there is no default. The
 * call is idempotent in effect (approving an already-approved PRD re-records the
 * approval of the current version) but never implicit.
 *
 * In ONE transaction (`lib/prd/approval.ts`) it:
 *   - advances the project `draft -> prd_ready` through the state machine, with its
 *     `status_changed` audit entry, and
 *   - writes the `artifact_approved` entry: ACTOR + action + timestamp + the exact
 *     `{ kind: "prd", name: "prd", version }` that was approved.
 *
 * THE LOCK: the next stage (decompose / agent-team) MUST call `assertPrdApproved()`,
 * which throws `PrdNotApprovedError` (409, `PRD_NOT_APPROVED`) until the CURRENT PRD
 * version has been approved — so the pipeline cannot run on an unapproved or
 * since-edited document.
 *
 * 404 for a project the caller does not own: a non-owner cannot approve.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const projectId = parseProjectId((await ctx.params).id);

    const result = await approvePrd(user.id, projectId);

    return NextResponse.json({
      project: result.project,
      artifact: result.artifact,
      approval: result.approval,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
