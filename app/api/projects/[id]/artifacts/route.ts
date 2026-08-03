import { NextResponse, type NextRequest } from "next/server";

import { BadRequestError, handleApiError } from "@/lib/api/errors";
import { listArtifacts, saveArtifact } from "@/lib/projects/artifacts";
import {
  parseArtifactBody,
  parseArtifactKind,
  parseArtifactName,
  parseJsonObject,
  parseProjectId,
} from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Project artifact collection (Projects & State Phase 2, PROJ-FR-01).
 *
 *   GET  /api/projects/:id/artifacts  -> { artifacts: [...] }
 *     The CURRENT version of each of the project's artifacts (bodies included).
 *   POST /api/projects/:id/artifacts  -> 201 { artifact }
 *     body: { "kind": "prd"|"vision"|"feature"|"agent",
 *             "name"?: <slug — required for `feature`/`agent`>,
 *             "body": <Markdown> }
 *     Saves a NEW VERSION. Prior versions are RETAINED, never overwritten
 *     (Open Q#2): the first save is version 1, the next 2, and so on.
 *
 * Auth/scoping: `requireUser()` (401 unauthenticated), and the repository
 * resolves the project with a `userId` predicate — artifacts of a project the
 * caller does not own are a 404, indistinguishable from a missing project
 * (Acceptance §7 #2).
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
    const artifacts = await listArtifacts(user.id, projectId);
    return NextResponse.json({ artifacts });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const projectId = parseProjectId((await ctx.params).id);
    const payload = await parseJsonObject(req);

    if (!("kind" in payload)) {
      throw new BadRequestError("Request body must include a `kind` field.");
    }
    if (!("body" in payload)) {
      throw new BadRequestError("Request body must include a `body` field.");
    }

    const fields = payload as { kind: unknown; name?: unknown; body: unknown };
    const artifact = await saveArtifact(user.id, projectId, {
      kind: parseArtifactKind(fields.kind),
      name: parseArtifactName(fields.name),
      body: parseArtifactBody(fields.body),
    });
    return NextResponse.json({ artifact }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
