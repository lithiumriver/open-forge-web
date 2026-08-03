import { describe, expect, it } from "vitest";

/**
 * Projects & State — project list / workspace UI logic (PROJ-FR-01…03 / UI §4,
 * ACC-03, ACC-04).
 *
 * Exercises the pure helpers behind the project list, the workspace shell, the
 * export controls: the lifecycle status TEXT (state is never encoded by color
 * alone), the transition controls derived from the state machine's
 * `nextStatuses`, and the export URLs the download links point at. No DOM
 * environment is required, so the default Node/Vitest suite stays green.
 */
import {
  artifactExportUrl,
  artifactKey,
  artifactLabel,
  formatDateTime,
  isProjectId,
  parseArtifactKey,
  parseTitleInput,
  projectZipExportUrl,
  statusActions,
  statusAnnouncement,
  statusBadgeClass,
  statusDescription,
  statusLabel,
} from "@/components/projects/project-logic";
import { PROJECT_STATUSES, TRANSITIONS } from "@/lib/projects/state-machine";

const UUID = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

describe("lifecycle status — text, never color alone (ACC-04)", () => {
  it("gives every one of the eight lifecycle states a human label", () => {
    for (const status of PROJECT_STATUSES) {
      const label = statusLabel(status);
      expect(label.length).toBeGreaterThan(0);
      // Never the raw enum leaking into the UI.
      expect(label).not.toContain("_");
    }
    expect(statusLabel("build_paused")).toBe("Build paused");
    expect(statusLabel("prd_ready")).toBe("PRD ready");
  });

  it("describes every state, so the workspace explains where the user is", () => {
    for (const status of PROJECT_STATUSES) {
      expect(statusDescription(status).length).toBeGreaterThan(0);
    }
  });

  it("badge classes keep the shared .badge base and add a per-status modifier", () => {
    expect(statusBadgeClass("draft")).toBe(
      "badge badge-status badge-status-draft",
    );
    // Underscores become hyphens so the class is a valid, conventional selector.
    expect(statusBadgeClass("build_paused")).toBe(
      "badge badge-status badge-status-build-paused",
    );
  });

  it("announces a status change in words for screen readers (ACC-03)", () => {
    expect(statusAnnouncement("pr_open")).toBe(
      "Project status is now PR open.",
    );
  });
});

describe("statusActions — controls come from the state machine", () => {
  it("offers exactly the legal transitions and nothing else", () => {
    for (const status of PROJECT_STATUSES) {
      const actions = statusActions(TRANSITIONS[status]);
      expect(actions.map((a) => a.status)).toEqual([...TRANSITIONS[status]]);
      for (const action of actions) {
        expect(action.label.length).toBeGreaterThan(0);
        expect(action.label).not.toContain("_");
      }
    }
  });

  it("offers no actions at the terminal state", () => {
    expect(statusActions(TRANSITIONS.complete)).toEqual([]);
  });

  it("uses build-specific verbs where a generic label would read badly", () => {
    // The build states are unreachable now (scope removed), but their action
    // labels remain defined for the exhaustive status maps.
    expect(statusActions(["building"])).toEqual([
      { status: "building", label: "Start build" },
    ]);
    expect(statusActions(["prd_ready"])).toEqual([
      { status: "prd_ready", label: "Mark as PRD ready" },
    ]);
  });
});

describe("artifact labels and selection keys", () => {
  it("labels singleton kinds by kind and multi kinds with their slug", () => {
    expect(artifactLabel("prd", "prd")).toBe("PRD");
    expect(artifactLabel("vision", "vision")).toBe("Product vision");
    expect(artifactLabel("feature", "projects-state")).toBe(
      "Feature: projects-state",
    );
    expect(artifactLabel("agent", "frontend-engineer")).toBe(
      "Agent: frontend-engineer",
    );
  });

  it("round-trips an artifact through its ?artifact= key", () => {
    expect(artifactKey("feature", "projects-state")).toBe(
      "feature:projects-state",
    );
    expect(parseArtifactKey("feature:projects-state")).toEqual({
      kind: "feature",
      name: "projects-state",
    });
  });

  it("rejects a malformed or unknown key rather than trusting the query string", () => {
    expect(parseArtifactKey(undefined)).toBeNull();
    expect(parseArtifactKey("")).toBeNull();
    expect(parseArtifactKey("prd")).toBeNull();
    expect(parseArtifactKey(":prd")).toBeNull();
    expect(parseArtifactKey("feature:")).toBeNull();
    expect(parseArtifactKey("bogus:thing")).toBeNull();
  });
});

describe("export URLs (PROJ-FR-03)", () => {
  it("points the Markdown link at the single-artifact export", () => {
    expect(artifactExportUrl(UUID, "prd", "prd")).toBe(
      `/api/projects/${UUID}/export?format=md&kind=prd&name=prd`,
    );
  });

  it("points the zip link at the whole-project export", () => {
    expect(projectZipExportUrl(UUID)).toBe(
      `/api/projects/${UUID}/export?format=zip`,
    );
  });

  it("encodes artifact names so a slug can never break out of the query", () => {
    const url = artifactExportUrl(UUID, "feature", "a b&c=d");
    expect(url).toContain("name=a+b%26c%3Dd");
    expect(url.split("?")[1]?.split("&")).toHaveLength(3);
  });
});

describe("new project title validation (mirrors the API)", () => {
  it("trims and accepts a real title", () => {
    expect(parseTitleInput("  Billing revamp ")).toEqual({
      ok: true,
      title: "Billing revamp",
    });
  });

  it("rejects an empty title and one past the server's 200-character bound", () => {
    expect(parseTitleInput("   ").ok).toBe(false);
    expect(parseTitleInput("x".repeat(201)).ok).toBe(false);
    expect(parseTitleInput("x".repeat(200)).ok).toBe(true);
  });
});

describe("misc formatting and guards", () => {
  it("formats timestamps deterministically in UTC (no hydration drift)", () => {
    expect(formatDateTime(new Date("2026-07-13T09:41:07.000Z"))).toBe(
      "2026-07-13 09:41 UTC",
    );
  });

  it("shape-checks a project id so a malformed one 404s before the DB", () => {
    expect(isProjectId(UUID)).toBe(true);
    expect(isProjectId("not-a-uuid")).toBe(false);
    expect(isProjectId("../../etc/passwd")).toBe(false);
  });
});
