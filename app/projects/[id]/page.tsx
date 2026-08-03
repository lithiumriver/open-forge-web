import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ArtifactPane } from "@/components/projects/ArtifactPane";
import { AuditLog } from "@/components/projects/AuditLog";
import { ErrorOverlay } from "@/components/projects/ErrorOverlay";
import { ExportControls } from "@/components/projects/ExportControls";
import { StatusActions } from "@/components/projects/StatusActions";
import {
  artifactLabel,
  isProjectId,
  parseArtifactKey,
  statusBadgeClass,
  statusDescription,
  statusLabel,
} from "@/components/projects/project-logic";
import { PipelinePanel } from "@/components/pipeline/PipelinePanel";
import { PrdPanel } from "@/components/prd/PrdPanel";
import { listAudit } from "@/lib/projects/audit";
import { ProjectNotFoundError } from "@/lib/projects/errors";
import { resumeProject, type ProjectCheckpoint } from "@/lib/projects/resume";
import { getSessionUser } from "@/lib/session";

/**
 * Project workspace shell (PROJ-US-01 / PROJ-FR-02, Projects & State §4).
 *
 * Server Component built on the RESUME CHECKPOINT: one `resumeProject()` call
 * returns the project, its lifecycle status, the non-terminal `errorMessage`
 * overlay, the current version of every artifact, and the legal `nextStatuses`.
 * That is the whole restore — reopening this page in a new session lands the user
 * exactly where they left off, with no client-side reconstruction.
 *
 * Data comes from the server-only `lib/projects` seam directly, not a self-fetch,
 * so ownership is enforced by the same `where: { id, userId }` predicate the API
 * uses. `resumeProject` throws `ProjectNotFoundError` for a project the caller
 * does not own — mapped to `notFound()` here, identical to an id that does not
 * exist, so a non-owner cannot even distinguish the two (Acceptance §7 #2).
 *
 * The shell hosts: the lifecycle header, the error overlay + retry, the artifact
 * viewer pane, the export controls, the PRD Chat mount point (a marked
 * placeholder — that feature owns it), and the audit log.
 */
export const dynamic = "force-dynamic";

export default async function ProjectWorkspacePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ artifact?: string }>;
}) {
  const user = await getSessionUser();
  if (!user) {
    redirect("/signin");
  }

  const { id } = await params;
  // Shape-check before the DB sees it: a malformed id is a 404, not a 500.
  if (!isProjectId(id)) {
    notFound();
  }

  let checkpoint: ProjectCheckpoint;
  try {
    checkpoint = await resumeProject(user.id, id);
  } catch (err) {
    // Not found OR not owned by this user — indistinguishable, by design.
    if (err instanceof ProjectNotFoundError) {
      notFound();
    }
    throw err;
  }

  const { project, status, errorMessage, artifacts, nextStatuses } = checkpoint;
  const { entries } = await listAudit(user.id, id);

  // Which artifact is open: the one named in `?artifact=`, else the first.
  const requested = parseArtifactKey((await searchParams).artifact);
  const selected =
    (requested
      ? artifacts.find(
          (a) => a.kind === requested.kind && a.name === requested.name,
        )
      : undefined) ??
    artifacts[0] ??
    null;

  return (
    <section className="workspace">
      <nav aria-label="Breadcrumb" className="breadcrumb">
        <Link href="/">← All projects</Link>
      </nav>

      <header className="workspace-header">
        <h1>{project.title}</h1>
        <p className="workspace-status">
          <span className="sr-only">Status:</span>
          <span className={statusBadgeClass(status)}>
            {statusLabel(status)}
          </span>
          <span className="workspace-status-desc">
            {statusDescription(status)}
          </span>
        </p>
      </header>

      {errorMessage ? <ErrorOverlay message={errorMessage} /> : null}

      <StatusActions projectId={project.id} nextStatuses={nextStatuses} />

      <ExportControls
        projectId={project.id}
        selected={
          selected
            ? {
                kind: selected.kind,
                name: selected.name,
                label: artifactLabel(selected.kind, selected.name),
              }
            : null
        }
      />

      {/* PRD Chat (PRD-FR-01…06): conversation, editable PRD document with
          per-section regeneration, and the blocking approval gate. The primary
          workspace, so it leads and spans the full width. */}
      <section className="pane" aria-labelledby="chat-heading">
        <h2 className="pane-heading" id="chat-heading">
          PRD chat
        </h2>
        <PrdPanel projectId={project.id} userId={user.id} />
      </section>

      {/* Pipeline (PIPE-FR-01/02): the decompose (optional) and agent-team stages,
          in sequence after PRD approval. */}
      <section className="pane" aria-labelledby="pipeline-heading">
        <h2 className="pane-heading" id="pipeline-heading">
          Pipeline
        </h2>
        <p className="pane-lead">
          After the PRD is approved: decompose it into a product vision and
          feature docs (recommended for large PRDs, but optional), then generate
          the specialist agent team. Each stage is approved before the next.
        </p>
        <PipelinePanel projectId={project.id} userId={user.id} />
      </section>

      <section className="pane" aria-labelledby="audit-heading">
        <h2 className="pane-heading" id="audit-heading">
          Audit log
        </h2>
        <p className="pane-lead">
          Every approval and significant action on this project, newest first.
        </p>
        <AuditLog entries={entries} viewer={user} />
      </section>

      {/* Artifacts: the current version of every generated document, at the
          bottom of the workspace. */}
      <section className="pane" aria-labelledby="artifacts-heading">
        <h2 className="pane-heading" id="artifacts-heading">
          Artifacts
        </h2>
        <ArtifactPane artifacts={artifacts} selected={selected} />
      </section>
    </section>
  );
}
