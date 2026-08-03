import { NextResponse, type NextRequest } from "next/server";

import { NotFoundError, handleApiError } from "@/lib/api/errors";
import {
  assertOwnedProject,
  getCurrentArtifact,
  listArtifacts,
} from "@/lib/projects/artifacts";
import { recordAudit } from "@/lib/projects/audit";
import {
  ZIP_CONTENT_TYPE,
  attachmentDisposition,
  exportArtifactMarkdown,
  exportProjectZip,
  projectZipFilename,
} from "@/lib/projects/export";
import {
  parseArtifactKind,
  parseExportFormat,
  parseProjectId,
} from "@/lib/projects/validation";
import { requireUser } from "@/lib/session";

/**
 * Artifact export (Projects & State Phase 2, PROJ-FR-03 / PROJ-US-02,
 * Acceptance §7 #3).
 *
 *   GET /api/projects/:id/export?format=zip                     (default)
 *     -> application/zip; attachment; filename="<title-slug>-docs.zip"
 *        The CURRENT version of every artifact, laid out as a repo holds them:
 *        docs/PRD.md, docs/product-vision.md, docs/features/<slug>.md,
 *        .claude/agents/<slug>.md
 *
 *   GET /api/projects/:id/export?format=md&kind=<kind>[&name=<slug>]
 *     -> text/markdown; attachment; filename="<name>.md"
 *        A SINGLE artifact's current version, body passed through verbatim.
 *
 * Auth/scoping: `requireUser()`; both paths resolve the project with a `userId`
 * predicate, so exporting a project you do not own is a 404 — no artifact bytes
 * ever cross an ownership boundary.
 *
 * Audit (PROJ-FR-04): a successful download records `export_downloaded` (who took
 * what out of the system, and when). Unlike the other audited actions there is no
 * DB write to be transactional WITH — a download is a pure read — so the entry is
 * written once the bytes are assembled and the export is certain to succeed. A
 * failed export (404/400) records nothing.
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
    const format = parseExportFormat(query.get("format"));

    if (format === "md") {
      const kind = parseArtifactKind(query.get("kind"));
      const name = query.get("name") ?? undefined;
      const artifact = await getCurrentArtifact(user.id, projectId, kind, name);
      if (!artifact) {
        throw new NotFoundError("Artifact not found");
      }
      const file = exportArtifactMarkdown(artifact);
      await recordAudit({
        projectId,
        userId: user.id,
        action: "export_downloaded",
        details: { format: "md", kind: artifact.kind, name: artifact.name },
      });
      return new NextResponse(file.body, {
        headers: {
          "content-type": file.contentType,
          "content-disposition": attachmentDisposition(file.filename),
        },
      });
    }

    // format === "zip" — the whole project's docs.
    const project = await assertOwnedProject(user.id, projectId);
    const artifacts = await listArtifacts(user.id, projectId);
    const zip = exportProjectZip(artifacts);

    await recordAudit({
      projectId,
      userId: user.id,
      action: "export_downloaded",
      details: { format: "zip" },
    });

    return new NextResponse(zip, {
      headers: {
        "content-type": ZIP_CONTENT_TYPE,
        "content-disposition": attachmentDisposition(
          projectZipFilename(project.title),
        ),
        "content-length": String(zip.byteLength),
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
