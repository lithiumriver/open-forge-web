import { NextResponse, type NextRequest } from "next/server";

import { NotFoundError, handleApiError } from "@/lib/api/errors";
import {
  getArtifactVersion,
  getCurrentArtifact,
} from "@/lib/projects/artifacts";
import {
  parseArtifactKind,
  parseArtifactVersion,
  parseProjectId,
} from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * A single logical artifact, addressed by `(kind, name)` — the same addressing
 * the repository uses (Projects & State Phase 2, PROJ-FR-01).
 *
 *   GET /api/projects/:id/artifacts/:kind/:name             -> { artifact }
 *     The CURRENT (newest) version.
 *   GET /api/projects/:id/artifacts/:kind/:name?version=2   -> { artifact }
 *     A specific PRIOR version — how an edit/regeneration is recovered (Open Q#2).
 *
 * Singleton kinds use their canonical slug, so addressing stays uniform:
 *   /artifacts/prd/prd  and  /artifacts/vision/product-vision
 *
 * Auth/scoping: `requireUser()`, and the repository scopes the project lookup to
 * the acting user — another user's artifact is a 404 (Acceptance §7 #2).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; kind: string; name: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const params = await ctx.params;
    const projectId = parseProjectId(params.id);
    const kind = parseArtifactKind(params.kind);
    const name = decodeURIComponent(params.name);

    const requested = req.nextUrl.searchParams.get("version");
    const artifact =
      requested === null
        ? await getCurrentArtifact(user.id, projectId, kind, name)
        : await getArtifactVersion(
            user.id,
            projectId,
            kind,
            parseArtifactVersion(requested),
            name,
          );

    if (!artifact) {
      throw new NotFoundError("Artifact not found");
    }
    return NextResponse.json({ artifact });
  } catch (err) {
    return handleApiError(err);
  }
}
