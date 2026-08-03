import { NextResponse, type NextRequest } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import { SSE_HEADERS } from "@/lib/chat";
import { assertWithinLimit } from "@/lib/limits";
import { resolveSectionTarget, streamPrdSectionRegeneration } from "@/lib/prd";
import {
  parseInstruction,
  parseOptionalJsonObject,
  parseSectionNumber,
} from "@/lib/prd/validation";
import { parseProjectId } from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Regenerate ONE top-level numbered section of the PRD (PRD-FR-05, Open Q#3).
 *
 *   POST /api/projects/:id/prd/sections/:number
 *     body (optional): { "instruction": "make the risks concrete" }
 *     -> 200 text/event-stream: `delta`* -> `done` | `error`
 *        done: { messageId, stopReason, usage, artifactId, version, section, fromVersion }
 *
 * POST-to-a-section means "rewrite this section". The `delta` frames carry the NEW
 * SECTION as it is produced (a generation, so it streams — NF-02); on completion the
 * section is spliced back into the stored document BY BYTE RANGE (`lib/prd/sections.ts`)
 * and saved as a new PRD version. Every other section is byte-identical (§6 scenario #3).
 *
 * Gates, in order, all before any token is generated: `requireUser()` (401) ->
 * `resolveSectionTarget()` (404 — not owned / no PRD / no such section, resolved BEFORE
 * the stream opens so it is a real status code) -> `assertWithinLimit()` (429, hard
 * block). A failed or aborted regeneration saves NO version: the PRD is untouched.
 *
 * Follow-up questions continue to work through the existing chat thread (`POST /api/chat`);
 * this endpoint is only the targeted rewrite.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; number: string }> },
): Promise<Response> {
  try {
    const user = await requireUser();
    const params = await ctx.params;
    const projectId = parseProjectId(params.id);
    const sectionNumber = parseSectionNumber(params.number);
    const instruction = parseInstruction(
      (await parseOptionalJsonObject(req)).instruction,
    );

    // 404s (not owned / no PRD / no such section) before limits and before Anthropic.
    const target = await resolveSectionTarget(
      user.id,
      projectId,
      sectionNumber,
    );
    await assertWithinLimit(user.id);

    const stream = streamPrdSectionRegeneration({
      user,
      projectId,
      target,
      instruction,
      signal: req.signal,
    });

    return new NextResponse(stream, { headers: SSE_HEADERS });
  } catch (err) {
    return handleApiError(err);
  }
}
