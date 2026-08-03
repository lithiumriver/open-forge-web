import { describe, expect, it } from "vitest";

/**
 * Pipeline stage UI — pure client logic (PIPE-FR-01 / AP-01 / ACC-03/04).
 *
 * The load-bearing derivation isolated as pure functions so it runs under the
 * default Node/Vitest suite with NO DOM:
 *
 *  - stage-state derivation from the PRD gate + decompose approval facts: whether
 *    decompose is OFFERED (optional, terminal) and which step is active.
 *  - approval facts → panel UI state (empty / locked / stale / approved).
 *  - accessible announcements for streaming + approval transitions.
 */
import {
  STAGE_COPY,
  pipelineView,
  stageApprovalAnnouncement,
  stageApprovalView,
  stageStreamAnnouncement,
  type StageApprovalFacts,
} from "@/components/pipeline/pipeline-logic";

const NONE: StageApprovalFacts = {
  hasArtifacts: false,
  approved: false,
  everApproved: false,
};
const GENERATED: StageApprovalFacts = {
  hasArtifacts: true,
  approved: false,
  everApproved: false,
};
const APPROVED: StageApprovalFacts = {
  hasArtifacts: true,
  approved: true,
  everApproved: true,
};
const STALE: StageApprovalFacts = {
  hasArtifacts: true,
  approved: false,
  everApproved: true,
};

describe("stageApprovalView", () => {
  it("is `empty` with no artifacts and cannot approve", () => {
    const view = stageApprovalView("decompose", NONE);
    expect(view.state).toBe("empty");
    expect(view.canApprove).toBe(false);
    expect(view.approved).toBe(false);
    expect(view.heading).toContain("decomposition");
  });

  it("is `locked` once generated but never approved — can approve", () => {
    const view = stageApprovalView("decompose", GENERATED);
    expect(view.state).toBe("locked");
    expect(view.canApprove).toBe(true);
    expect(view.tag).toBe("Action required");
  });

  it("is `approved` when the current set is approved — cannot re-approve", () => {
    const view = stageApprovalView("decompose", APPROVED);
    expect(view.state).toBe("approved");
    expect(view.canApprove).toBe(false);
    expect(view.approved).toBe(true);
    expect(view.tag).toBe("Approved");
  });

  it("is `stale` when approved once but changed since — can re-approve", () => {
    const view = stageApprovalView("decompose", STALE);
    expect(view.state).toBe("stale");
    expect(view.canApprove).toBe(true);
    expect(view.heading).toContain("re-approve");
  });

  it("uses the stage's noun in its copy (no color-only state, ACC-04)", () => {
    expect(stageApprovalView("decompose", GENERATED).detail).toContain(
      STAGE_COPY.decompose.noun,
    );
  });
});

describe("pipelineView — PRD not approved", () => {
  const view = pipelineView({
    status: "draft",
    prdApproved: false,
    decompose: NONE,
  });

  it("locks the decompose stage behind the PRD gate", () => {
    expect(view.decomposeStatus).toBe("locked");
    expect(view.decomposeOffered).toBe(false);
    expect(view.activeStage).toBe("prd");
    expect(view.lockedReason).toContain("Approve the PRD");
  });
});

describe("pipelineView — PRD approved, nothing generated", () => {
  const view = pipelineView({
    status: "prd_ready",
    prdApproved: true,
    decompose: NONE,
  });

  it("offers decompose (optional) and makes it the active step", () => {
    expect(view.decomposeStatus).toBe("active");
    expect(view.decomposeOffered).toBe(true);
    expect(view.activeStage).toBe("decompose");
    expect(view.summary).toContain("optional");
  });
});

describe("pipelineView — decompose approved (pipeline complete)", () => {
  const view = pipelineView({
    status: "decomposed",
    prdApproved: true,
    decompose: APPROVED,
  });

  it("marks decompose done and closes the pipeline", () => {
    expect(view.decomposeStatus).toBe("done");
    expect(view.decomposeOffered).toBe(false);
    expect(view.activeStage).toBe("complete");
    expect(view.summary).toContain("approved");
  });
});

describe("announcements (ACC-03)", () => {
  it("announces stream phase transitions", () => {
    expect(stageStreamAnnouncement("decompose", "streaming")).toContain(
      "being generated",
    );
    expect(stageStreamAnnouncement("decompose", "done")).toContain("complete");
    expect(stageStreamAnnouncement("decompose", "error")).toContain("failed");
  });

  it("announces approval-state transitions", () => {
    expect(stageApprovalAnnouncement("decompose", "approved")).toContain(
      "approved",
    );
    expect(stageApprovalAnnouncement("decompose", "stale")).toContain(
      "Re-approve",
    );
    expect(stageApprovalAnnouncement("decompose", "locked")).toContain(
      "not approved",
    );
  });
});
