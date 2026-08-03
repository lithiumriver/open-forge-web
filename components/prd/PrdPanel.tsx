import { listTurns } from "@/lib/chat";
import { getPrdApproval } from "@/lib/prd";
import { getCurrentArtifact } from "@/lib/projects/artifacts";

import { PrdApprovalPanel } from "./PrdApprovalPanel";
import { PrdChat, type ChatTurnView } from "./PrdChat";
import { PrdDocument } from "./PrdDocument";
import { sectionControls } from "./prd-chat-logic";

/**
 * PRD Chat mount point (PRD-FR-01…06) — the Server Component that owns data
 * loading for the whole feature and composes the three client surfaces.
 *
 * Data comes from the server-only `lib/chat` + `lib/prd` + `lib/projects` seams
 * DIRECTLY (not a self-fetch), so ownership is enforced by the same
 * `where: { id, userId }` predicate the API uses — the same convention as the
 * workspace shell. Only client-safe, serializable projections cross into the
 * client components; nothing `server-only` is bundled.
 *
 * Every mutation in the client children ends in `router.refresh()`, which re-runs
 * THIS component, so the document, its version, the section list and the approval
 * state always reflect the persisted truth.
 */
export async function PrdPanel({
  projectId,
  userId,
}: {
  projectId: string;
  userId: string;
}) {
  const [turns, artifact, approval] = await Promise.all([
    listTurns(userId, projectId),
    getCurrentArtifact(userId, projectId, "prd", "prd"),
    getPrdApproval(userId, projectId),
  ]);

  const turnViews: ChatTurnView[] = turns.map((turn) => ({
    id: turn.id,
    role: turn.role,
    content: turn.content,
    complete: turn.complete,
  }));

  const artifactView = artifact
    ? { body: artifact.body, version: artifact.version }
    : null;

  const sections = artifact ? sectionControls(artifact.body) : [];

  return (
    <div className="prd-panel">
      <section className="prd-panel-section" aria-label="PRD conversation">
        <PrdChat projectId={projectId} initialTurns={turnViews} />
      </section>

      <section className="prd-panel-section" aria-label="PRD document">
        <PrdDocument
          projectId={projectId}
          artifact={artifactView}
          sections={sections}
        />
      </section>

      <section className="prd-panel-section" aria-label="PRD approval">
        <PrdApprovalPanel
          projectId={projectId}
          approval={{
            currentVersion: approval.currentVersion,
            approvedVersion: approval.approvedVersion,
            approved: approval.approved,
          }}
        />
      </section>
    </div>
  );
}
