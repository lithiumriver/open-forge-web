import { NextResponse, type NextRequest } from "next/server";

import {
  BadRequestError,
  NotFoundError,
  handleApiError,
} from "@/lib/api/errors";
import {
  deleteProject,
  getProject,
  updateProject,
} from "@/lib/projects/repository";
import type { ProjectStatus } from "@/lib/projects/state-machine";
import {
  parseJsonObject,
  parseProjectId,
  parseStatus,
  parseTitle,
} from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Single-project endpoints (Projects & State, PROJ-FR-01/02), scoped to the
 * acting user via `requireUser()`. A project owned by ANOTHER user is reported
 * as 404, indistinguishable from a missing one — never leaked (Acceptance §7 #2).
 *
 *   GET    /api/projects/:id   -> { project }   (404 if missing / not owned)
 *   PATCH  /api/projects/:id   -> { project }   (title and/or status)
 *     body: { "title"?: string, "status"?: ProjectStatus }
 *     Status changes go THROUGH the state machine; illegal transitions are
 *     rejected 400 `ILLEGAL_TRANSITION` (lib/projects/state-machine.ts).
 *   DELETE /api/projects/:id   -> 204           (404 if missing / not owned)
 *
 * Auth: `requireUser()` -> 401 when unauthenticated.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const id = parseProjectId((await ctx.params).id);
    const project = await getProject(user.id, id);
    if (!project) {
      throw new NotFoundError("Project not found");
    }
    return NextResponse.json({ project });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const id = parseProjectId((await ctx.params).id);
    const body = await parseJsonObject(req);

    const changes: { title?: string; status?: ProjectStatus } = {};
    if ("title" in body) {
      changes.title = parseTitle((body as { title: unknown }).title);
    }
    if ("status" in body) {
      changes.status = parseStatus((body as { status: unknown }).status);
    }
    if (changes.title === undefined && changes.status === undefined) {
      throw new BadRequestError(
        "Request body must include `title` and/or `status`.",
      );
    }

    const project = await updateProject(user.id, id, changes);
    return NextResponse.json({ project });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(
  _req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const id = parseProjectId((await ctx.params).id);
    await deleteProject(user.id, id);
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return handleApiError(err);
  }
}
