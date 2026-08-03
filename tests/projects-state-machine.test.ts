import { describe, expect, it } from "vitest";

import {
  IllegalTransitionError,
  PROJECT_STATUSES,
  TRANSITIONS,
  assertTransition,
  canTransition,
  isProjectStatus,
  type ProjectStatus,
} from "@/lib/projects/state-machine";

/**
 * Projects & State — Phase 1 unit tests for the project state machine
 * (PROJ-FR-02). Pure; no DB, no network.
 *
 * Covers: the full eight-value enum list (all kept, no DB migration), every legal
 * transition, that every ILLEGAL pair throws, and that the agent-team + build
 * states are RESERVED/UNREACHABLE (no edges lead into them; scope removed).
 */

/**
 * The authoritative legal edges, restated here independently of TRANSITIONS. The
 * agent-team + Orchestrated Build scope was removed, so the reachable graph ends at
 * the terminal deliverable states `prd_ready` (skip decompose) and `decomposed`.
 */
const LEGAL: ReadonlyArray<[ProjectStatus, ProjectStatus]> = [
  ["draft", "prd_ready"],
  ["prd_ready", "decomposed"],
  ["prd_ready", "draft"],
  ["decomposed", "prd_ready"],
];

/** States kept in the enum but no longer reachable (build scope removed). */
const RESERVED: readonly ProjectStatus[] = [
  "agents_ready",
  "building",
  "build_paused",
  "pr_open",
  "complete",
];

const legalKey = (from: ProjectStatus, to: ProjectStatus) => `${from}->${to}`;
const LEGAL_SET = new Set(LEGAL.map(([f, t]) => legalKey(f, t)));

describe("ProjectStatus — the eight Vision §10 lifecycle states", () => {
  it("declares exactly the eight states in canonical forward order", () => {
    expect([...PROJECT_STATUSES]).toEqual([
      "draft",
      "prd_ready",
      "decomposed",
      "agents_ready",
      "building",
      "build_paused",
      "pr_open",
      "complete",
    ]);
  });

  it("`isProjectStatus` accepts the eight states and rejects anything else", () => {
    for (const s of PROJECT_STATUSES) {
      expect(isProjectStatus(s)).toBe(true);
    }
    for (const bogus of ["error", "ERROR", "Draft", "", null, 3, undefined]) {
      expect(isProjectStatus(bogus)).toBe(false);
    }
  });

  it("has a transition entry for every state (no state is unreachable in the map)", () => {
    for (const s of PROJECT_STATUSES) {
      expect(TRANSITIONS[s]).toBeDefined();
      // Every target must itself be a known state.
      for (const target of TRANSITIONS[s]) {
        expect(PROJECT_STATUSES).toContain(target);
      }
    }
    expect(Object.keys(TRANSITIONS).sort()).toEqual(
      [...PROJECT_STATUSES].sort(),
    );
  });
});

describe("canTransition — legal edges", () => {
  it.each(LEGAL)("allows %s -> %s", (from, to) => {
    expect(canTransition(from, to)).toBe(true);
    expect(() => assertTransition(from, to)).not.toThrow();
  });

  it("models the reachable forward flow draft -> prd_ready -> decomposed", () => {
    const forward: ProjectStatus[] = ["draft", "prd_ready", "decomposed"];
    for (let i = 0; i < forward.length - 1; i += 1) {
      expect(canTransition(forward[i], forward[i + 1])).toBe(true);
    }
  });

  it("makes skip-decompose end at `prd_ready` (prd_ready -> agents_ready is now illegal)", () => {
    // The agent-team stage was removed: `prd_ready` no longer leads to `agents_ready`.
    expect(canTransition("prd_ready", "agents_ready")).toBe(false);
    // `prd_ready` is a terminal deliverable — decompose (optional) or revise only.
    expect([...TRANSITIONS.prd_ready].sort()).toEqual(["decomposed", "draft"]);
  });

  it("treats every reserved (build-scope) state as having NO outgoing transitions", () => {
    for (const from of RESERVED) {
      expect(TRANSITIONS[from]).toEqual([]);
      for (const to of PROJECT_STATUSES) {
        expect(canTransition(from, to)).toBe(false);
      }
    }
  });

  it("makes the reserved (build-scope) states UNREACHABLE — no edge leads into them", () => {
    for (const target of RESERVED) {
      for (const from of PROJECT_STATUSES) {
        expect(canTransition(from, target)).toBe(false);
      }
    }
  });
});

describe("canTransition / assertTransition — illegal edges", () => {
  it("rejects every pair not in the legal set (all 8x8 combinations)", () => {
    for (const from of PROJECT_STATUSES) {
      for (const to of PROJECT_STATUSES) {
        const expected = LEGAL_SET.has(legalKey(from, to));
        expect(canTransition(from, to)).toBe(expected);
        if (!expected) {
          expect(() => assertTransition(from, to)).toThrow(
            IllegalTransitionError,
          );
        }
      }
    }
  });

  it("rejects skipping ahead (draft -> building) and jumping to complete", () => {
    expect(canTransition("draft", "building")).toBe(false);
    expect(canTransition("draft", "complete")).toBe(false);
    expect(canTransition("agents_ready", "complete")).toBe(false);
    expect(() => assertTransition("draft", "building")).toThrow(
      IllegalTransitionError,
    );
  });

  it("treats a same-state no-op as NOT a transition", () => {
    for (const s of PROJECT_STATUSES) {
      expect(canTransition(s, s)).toBe(false);
    }
  });

  it("throws a typed error carrying from/to, a 400 status and a stable code", () => {
    try {
      assertTransition("draft", "complete");
      expect.unreachable("assertTransition should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(IllegalTransitionError);
      const e = err as IllegalTransitionError;
      expect(e.status).toBe(400);
      expect(e.code).toBe("ILLEGAL_TRANSITION");
      expect(e.from).toBe("draft");
      expect(e.to).toBe("complete");
      expect(e.message).toContain("draft");
      expect(e.message).toContain("complete");
    }
  });
});
