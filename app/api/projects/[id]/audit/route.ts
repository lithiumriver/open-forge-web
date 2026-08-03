import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { listAudit } from "@/lib/projects/audit";
import {
  parseAuditCursor,
  parseAuditLimit,
  parseAuditOrder,
  parseProjectId,
} from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Per-project audit log (Projects & State Phase 3 — PROJ-FR-04, SP-06,
 * Acceptance §7 #4). The data behind the audit-log view (built by
 * frontend-engineer): who approved/did what on this project, and when.
 *
 *   GET /api/projects/:id/audit[?limit=&cursor=&order=]
 *     -> 200 {
 *          "entries": [
 *            { "id": <uuid>,
 *              "projectId": <uuid>,
 *              "userId": <uuid>,          // the ACTOR — who
 *              "action": "status_changed" // what  (a closed enum, see lib/projects/audit.ts)
 *                       | "artifact_saved" | "artifact_approved" | "project_created"
 *                       | "project_deleted" | "export_downloaded"
 *                       | "build_action_approved" | "build_action_denied",
 *              "details": { ... } | null, // what it was acted on, e.g.
 *                                         //   { "from": "draft", "to": "prd_ready" }
 *                                         //   { "kind": "prd", "name": "prd", "version": 2 }
 *              "createdAt": <ISO-8601>    // when
 *            }, ...
 *          ],
 *          "nextCursor": <uuid> | null    // feed back as ?cursor= for the next page
 *        }
 *
 * ORDERING: `createdAt`, then `id` as a total-order tiebreaker — NEWEST FIRST by
 * default (the view opens on the most recent activity). `?order=asc` reads the
 * project's history forwards instead. `?limit=` defaults to 50, hard-capped at 200.
 *
 * Auth/scoping: `requireUser()` (401 unauthenticated); `listAudit` resolves the
 * project with a `where: { id, userId }` predicate BEFORE reading any audit row, so
 * another user's trail is a 404 — indistinguishable from a missing project, never
 * leaked (Acceptance §7 #2). A `?cursor=` belonging to a different project is
 * rejected 400 rather than honoured, so paging cannot be used to probe across the
 * boundary either.
 *
 * There is deliberately no POST/PATCH/DELETE: the trail is APPEND-ONLY and is
 * written only from inside the actions it records (lib/projects/audit.ts).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const projectId = parseProjectId((await ctx.params).id);
    const query = req.nextUrl.searchParams;

    const page = await listAudit(user.id, projectId, {
      limit: parseAuditLimit(query.get("limit")),
      cursor: parseAuditCursor(query.get("cursor")),
      order: parseAuditOrder(query.get("order")),
    });

    return NextResponse.json(page);
  } catch (err) {
    return handleApiError(err);
  }
}
