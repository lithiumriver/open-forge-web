import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { approveDecomposition } from "@/lib/pipeline";
import { parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * THE DECOMPOSE APPROVAL CHECKPOINT (PIPE-FR-01 / AP-01).
 *
 *   POST /api/projects/:id/decompose/approve -> 200 { project, approval }
 *
 * Explicit and user-initiated: nothing auto-approves. In ONE transaction
 * (`lib/pipeline/approval.ts`) it:
 *   - advances the project `prd_ready -> decomposed` through the state machine, with
 *     its `status_changed` audit entry, and
 *   - writes the `artifact_approved` entry: ACTOR + action + timestamp + a payload that
 *     names the exact vision + feature versions approved.
 *
 * Decomposition is OPTIONAL (feature Open Q#1): approving advances the project along the
 * legal `prd_ready -> decomposed` edge, but the agent-team stage is not obliged to
 * require it.
 *
 * 404 for a project the caller does not own, or one with no decomposition to approve.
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

    const result = await approveDecomposition(user.id, projectId);

    return NextResponse.json({
      project: result.project,
      approval: result.approval,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
