import { getDecomposition } from "@/lib/pipeline";
import { getPrdApproval } from "@/lib/prd";
import { artifactLabel } from "@/components/projects/project-logic";

import { PipelineStage, type StageArtifactView } from "./PipelineStage";
import { pipelineView, type StageApprovalFacts } from "./pipeline-logic";

/**
 * Pipeline mount point (PIPE-FR-01) — the Server Component that owns data loading
 * for the decompose stage and composes it after PRD approval:
 *
 *   PRD (approved) → [Decompose (optional, terminal)]
 *
 * Data comes from the server-only `lib/pipeline` + `lib/prd` seams DIRECTLY (not a
 * self-fetch), so ownership is enforced by the same `where: { id, userId }`
 * predicate the API uses — the same convention as the workspace shell and
 * `PrdPanel`. Only client-safe, serializable projections cross into the client
 * (`PipelineStage`); nothing `server-only` is bundled.
 *
 * The stage-state derivation (whether decompose is offered) lives in the pure
 * `pipeline-logic` module, unit-tested with no DOM. Every mutation in the client
 * children ends in `router.refresh()`, which re-runs THIS component, so the
 * artifacts, versions, approval state and lifecycle status always reflect the
 * persisted truth.
 */
export async function PipelinePanel({
  projectId,
  userId,
}: {
  projectId: string;
  userId: string;
}) {
  const [prd, decomposition] = await Promise.all([
    getPrdApproval(userId, projectId),
    getDecomposition(userId, projectId),
  ]);

  const prdApproved = prd.approved;
  const status = decomposition.approval.status;

  const decomposeFacts: StageApprovalFacts = {
    hasArtifacts:
      decomposition.vision !== null && decomposition.features.length > 0,
    approved: decomposition.approval.approved,
    everApproved: decomposition.approval.approvedAt !== null,
  };

  const view = pipelineView({
    status,
    prdApproved,
    decompose: decomposeFacts,
  });

  const decomposeArtifacts: StageArtifactView[] = [
    ...(decomposition.vision
      ? [
          {
            id: decomposition.vision.id,
            label: artifactLabel(
              decomposition.vision.kind,
              decomposition.vision.name,
            ),
            version: decomposition.vision.version,
            body: decomposition.vision.body,
          },
        ]
      : []),
    ...decomposition.features.map((feature) => ({
      id: feature.id,
      label: artifactLabel(feature.kind, feature.name),
      version: feature.version,
      body: feature.body,
    })),
  ];

  return (
    <div className="pipeline-panel">
      <p className="pipeline-summary" role="status">
        {view.summary}
      </p>

      <ol className="pipeline-steps">
        <li className="pipeline-step pipeline-step-done">
          <span className="pipeline-step-name">1. PRD</span>
          <span className="pipeline-step-state">
            {prdApproved ? "Approved" : "Not approved"}
          </span>
        </li>
        <li className={`pipeline-step pipeline-step-${view.decomposeStatus}`}>
          <span className="pipeline-step-name">2. Decompose</span>
          <span className="pipeline-step-state">
            {view.decomposeStatus === "done"
              ? "Approved"
              : view.decomposeStatus === "active"
                ? "Optional — available"
                : "Locked"}
          </span>
        </li>
      </ol>

      <PipelineStage
        projectId={projectId}
        stage="decompose"
        unlocked={view.prdApproved}
        lockedReason={view.lockedReason}
        optional
        artifacts={decomposeArtifacts}
        approvalFacts={decomposeFacts}
      />
    </div>
  );
}
