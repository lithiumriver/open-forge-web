import { NextResponse, type NextRequest } from "next/server";

import { BadRequestError, handleApiError } from "@/lib/api/errors";
import { getPrdApproval } from "@/lib/prd";
import { parseOptionalJsonObject, parsePrdBody } from "@/lib/prd/validation";
import { getCurrentArtifact, saveArtifact } from "@/lib/projects/artifacts";
import { parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * The project's PRD (PRD-FR-04 — edit the generated PRD in-app before approval).
 *
 *   GET /api/projects/:id/prd  -> { artifact: <current PRD | null>, approval }
 *     The current PRD plus its approval state, so the viewer/editor and the
 *     "Approve PRD to continue" panel render from one request.
 *
 *   PUT /api/projects/:id/prd  -> 200 { artifact, approval }
 *     body: { "body": <edited Markdown> }
 *     Saves the user's edits as a NEW VERSION (`saveArtifact` is append-only: the
 *     prior version is retained, never mutated in place, and the persistence layer
 *     writes the `artifact_saved` audit row in the same transaction). This is what
 *     makes edits survive a reload (§6 scenario #2).
 *
 *     A save also RE-LOCKS the pipeline: the new version has not been approved, so
 *     `assertPrdApproved` refuses the next stage until the user approves again — an
 *     approval is a decision about a specific document (see `lib/prd/approval.ts`).
 *
 * Auth/scoping: `requireUser()` (401), and every repository call resolves the project
 * with a `userId` predicate — another user's PRD is a 404, indistinguishable from a
 * missing project (Acceptance §7 #2).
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

    const [artifact, approval] = await Promise.all([
      getCurrentArtifact(user.id, projectId, "prd", "prd"),
      getPrdApproval(user.id, projectId),
    ]);

    return NextResponse.json({ artifact, approval });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const projectId = parseProjectId((await ctx.params).id);

    const payload = await parseOptionalJsonObject(req);
    if (!("body" in payload)) {
      throw new BadRequestError("Request body must include a `body` field.");
    }

    const artifact = await saveArtifact(user.id, projectId, {
      kind: "prd",
      name: "prd",
      body: parsePrdBody(payload.body),
    });

    return NextResponse.json({
      artifact,
      approval: await getPrdApproval(user.id, projectId),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
