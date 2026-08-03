import { describe, expect, it } from "vitest";

/**
 * Projects & State — audit-log VIEW logic (PROJ-FR-04 / UI §4).
 *
 * Exercises the pure helpers behind the per-project audit table: the raw action
 * enum rendered as a human label, the typed `details` JSON summarised in words
 * (from -> to status, artifact kind/name/version, export format), and the actor
 * label. `details` is a JSON column, so these must degrade rather than throw on
 * an unexpected shape. No DOM environment is required.
 */
import {
  auditActionLabel,
  auditActorLabel,
  auditDetailsSummary,
} from "@/components/projects/audit-logic";
import { AUDIT_ACTIONS } from "@/lib/projects/audit";

describe("audit log rendering (PROJ-FR-04)", () => {
  it("gives every audit action a human label — never the raw enum", () => {
    for (const action of AUDIT_ACTIONS) {
      const label = auditActionLabel(action);
      expect(label).not.toContain("_");
      expect(label.length).toBeGreaterThan(0);
    }
    expect(auditActionLabel("status_changed")).toBe("Status changed");
    expect(auditActionLabel("artifact_approved")).toBe("Artifact approved");
  });

  it("humanises an unknown action instead of leaking the enum", () => {
    expect(auditActionLabel("some_new_action")).toBe("Some new action");
  });

  it("summarises a status change with both labels, not the enum", () => {
    expect(
      auditDetailsSummary("status_changed", { from: "draft", to: "prd_ready" }),
    ).toBe("Draft → PRD ready");
  });

  it("summarises artifact saves/approvals with the artifact and version", () => {
    expect(
      auditDetailsSummary("artifact_saved", {
        kind: "feature",
        name: "projects-state",
        version: 2,
      }),
    ).toBe("Feature: projects-state (v2)");
    expect(
      auditDetailsSummary("artifact_approved", {
        kind: "prd",
        name: "prd",
        version: 3,
      }),
    ).toBe("PRD (v3)");
  });

  it("summarises exports by format", () => {
    expect(auditDetailsSummary("export_downloaded", { format: "zip" })).toBe(
      "Project zip",
    );
    expect(
      auditDetailsSummary("export_downloaded", {
        format: "md",
        kind: "prd",
        name: "prd",
      }),
    ).toBe("Markdown — PRD");
  });

  it("summarises project creation with the title", () => {
    expect(auditDetailsSummary("project_created", { title: "Billing" })).toBe(
      "“Billing”",
    );
  });

  it("degrades to an empty summary on absent/odd JSON rather than throwing", () => {
    // `details` is a JSON column: the UI must never trust its shape.
    expect(auditDetailsSummary("status_changed", null)).toBe("");
    expect(auditDetailsSummary("status_changed", {})).toBe("");
    expect(auditDetailsSummary("artifact_saved", { kind: "prd" })).toBe("");
    expect(auditDetailsSummary("export_downloaded", { format: "xml" })).toBe(
      "",
    );
    expect(auditDetailsSummary("project_created", "a string")).toBe("");
    expect(auditDetailsSummary("unknown_action", { a: 1 })).toBe("");
  });

  it("names the viewer as the actor, and never infers another user's identity", () => {
    const viewer = { id: "u1", email: "dev@example.com" };
    expect(auditActorLabel("u1", viewer)).toBe("dev@example.com");
    expect(auditActorLabel("u1", { id: "u1" })).toBe("You");
    expect(auditActorLabel("u2", viewer)).toBe("Another user");
  });
});
