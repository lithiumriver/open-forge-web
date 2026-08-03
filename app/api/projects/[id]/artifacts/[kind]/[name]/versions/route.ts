import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { getArtifactHistory } from "@/lib/projects/artifacts";
import { parseArtifactKind, parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Version history of one logical artifact (Projects & State Phase 2, Open Q#2 —
 * "keep prior versions so edits/regenerations are recoverable").
 *
 *   GET /api/projects/:id/artifacts/:kind/:name/versions
 *     -> { versions: [{ id, kind, name, version, isCurrent, createdAt, ... }] }
 *        Newest first. Bodies are OMITTED — a history of full Markdown documents
 *        would be huge; fetch one with `?version=N` on the artifact route.
 *
 * Auth/scoping: `requireUser()`, project resolved with a `userId` predicate —
 * another user's artifact history is a 404 (Acceptance §7 #2).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ id: string; kind: string; name: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const params = await ctx.params;
    const versions = await getArtifactHistory(
      user.id,
      parseProjectId(params.id),
      parseArtifactKind(params.kind),
      decodeURIComponent(params.name),
    );
    return NextResponse.json({ versions });
  } catch (err) {
    return handleApiError(err);
  }
}
