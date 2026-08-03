import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { getDecomposition } from "@/lib/pipeline";
import { parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * The project's decomposition (PIPE-FR-01) — the read side for the viewer + the
 * "Approve decomposition to continue" panel.
 *
 *   GET /api/projects/:id/decompose -> { vision, features, approval }
 *     The current product-vision artifact (or `null`), the current feature artifacts,
 *     and the decompose approval state (approved / versions), so the artifact viewer
 *     and approval panel render from one request.
 *
 * Auth/scoping: `requireUser()` (401), and every repository call resolves the project
 * with a `userId` predicate — another user's decomposition is a 404, indistinguishable
 * from a missing project.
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

    const decomposition = await getDecomposition(user.id, projectId);

    return NextResponse.json(decomposition);
  } catch (err) {
    return handleApiError(err);
  }
}
