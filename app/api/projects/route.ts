import { NextResponse, type NextRequest } from "next/server";

import { BadRequestError, handleApiError } from "@/lib/api/errors";
import { createProject, listProjects } from "@/lib/projects/repository";
import { parseJsonObject, parseTitle } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Project collection endpoints (Projects & State, PROJ-FR-01), scoped to the
 * acting user via `requireUser()`.
 *
 *   GET  /api/projects   -> { projects: [...] }   (ONLY the caller's projects)
 *   POST /api/projects   -> 201 { project }        (created in status `draft`)
 *     body: { "title": <non-empty string> }
 *
 * Auth: `requireUser()` -> 401 when unauthenticated. Invalid input -> 400, via
 * the shared typed error handler (lib/api/errors.ts).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const projects = await listProjects(user.id);
    return NextResponse.json({ projects });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireUser();

    const body = await parseJsonObject(req);
    if (!("title" in body)) {
      throw new BadRequestError("Request body must include a `title` field.");
    }

    const title = parseTitle((body as { title: unknown }).title);
    const project = await createProject({ userId: user.id, title });
    return NextResponse.json({ project }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
