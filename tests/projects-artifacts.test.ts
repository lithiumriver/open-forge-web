import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Projects & State — Phase 2 unit tests: VERSION INCREMENT LOGIC (PROJ-FR-01,
 * feature Open Q#2 — "keep prior versions so edits/regenerations are
 * recoverable").
 *
 * Prisma is replaced with an in-memory fake of the `artifacts` table that
 * enforces the real constraint that makes versioning correct — the
 * `@@unique([projectId, kind, name, version])` index. So this exercises the
 * ACTUAL repository logic (read head -> demote -> insert version+1), not a
 * restatement of it. No DB, no network.
 */

interface Row {
  id: string;
  projectId: string;
  kind: string;
  name: string;
  body: string;
  version: number;
  isCurrent: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** The fake table, plus the owning-project lookup the repository scopes through. */
const store = vi.hoisted(() => ({
  rows: [] as Row[],
  /** Projects that exist, keyed `${userId}:${projectId}` — the ownership gate. */
  owned: new Set<string>(),
  seq: 0,
  /**
   * Phase 3: `saveArtifact` records an `artifact_saved` entry INSIDE its
   * transaction, so the fake client needs an `audit` table too. Captured here so
   * the tests can assert the version insert and its audit row stay in lockstep.
   */
  audit: [] as Array<Record<string, unknown>>,
}));

function matches(row: Row, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(
    ([key, value]) =>
      (row as unknown as Record<string, unknown>)[key] === value,
  );
}

function project(row: Row, select?: Record<string, boolean>): unknown {
  if (!select) return { ...row };
  return Object.fromEntries(
    Object.keys(select).map((k) => [
      k,
      (row as unknown as Record<string, unknown>)[k],
    ]),
  );
}

function sortRows(rows: Row[], orderBy?: unknown): Row[] {
  const clauses = (
    Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []
  ) as Array<Record<string, "asc" | "desc">>;
  return [...rows].sort((a, b) => {
    for (const clause of clauses) {
      for (const [key, dir] of Object.entries(clause)) {
        const av = (a as unknown as Record<string, string | number>)[key];
        const bv = (b as unknown as Record<string, string | number>)[key];
        if (av === bv) continue;
        return (av < bv ? -1 : 1) * (dir === "desc" ? -1 : 1);
      }
    }
    return 0;
  });
}

vi.mock("@/lib/db", () => {
  const artifact = {
    findFirst: async ({
      where,
      orderBy,
      select,
    }: {
      where?: Record<string, unknown>;
      orderBy?: unknown;
      select?: Record<string, boolean>;
    }) => {
      const hits = sortRows(
        store.rows.filter((r) => matches(r, where)),
        orderBy,
      );
      return hits.length > 0 ? project(hits[0]!, select) : null;
    },
    findMany: async ({
      where,
      orderBy,
      select,
    }: {
      where?: Record<string, unknown>;
      orderBy?: unknown;
      select?: Record<string, boolean>;
    }) =>
      sortRows(
        store.rows.filter((r) => matches(r, where)),
        orderBy,
      ).map((r) => project(r, select)),
    updateMany: async ({
      where,
      data,
    }: {
      where?: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => {
      const hits = store.rows.filter((r) => matches(r, where));
      for (const row of hits) Object.assign(row, data);
      return { count: hits.length };
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      // Enforce @@unique([projectId, kind, name, version]) exactly as Postgres
      // would — Prisma surfaces the violation as P2002.
      const clash = store.rows.some(
        (r) =>
          r.projectId === data.projectId &&
          r.kind === data.kind &&
          r.name === data.name &&
          r.version === data.version,
      );
      if (clash) {
        throw Object.assign(new Error("Unique constraint failed"), {
          code: "P2002",
        });
      }
      store.seq += 1;
      const row: Row = {
        id: `artifact-${store.seq}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...(data as unknown as Omit<Row, "id" | "createdAt" | "updatedAt">),
      };
      store.rows.push(row);
      return { ...row };
    },
  };

  const audit = {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = {
        id: `audit-${store.audit.length + 1}`,
        createdAt: new Date(),
        ...data,
      };
      store.audit.push(row);
      return row;
    },
  };

  return {
    prisma: {
      project: {
        findFirst: async ({
          where,
        }: {
          where: { id: string; userId: string };
        }) =>
          store.owned.has(`${where.userId}:${where.id}`)
            ? {
                id: where.id,
                userId: where.userId,
                title: "P",
                status: "draft",
              }
            : null,
      },
      artifact,
      audit,
      // Interactive transaction: hand the callback the same (fake) client. A
      // rollback is not simulated; the tests that matter here never depend on one.
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ artifact, audit }),
    },
  };
});

import {
  canonicalArtifactName,
  getArtifactHistory,
  getArtifactVersion,
  getCurrentArtifact,
  listArtifacts,
  saveArtifact,
} from "@/lib/projects/artifacts";
import {
  InvalidArtifactError,
  ProjectNotFoundError,
} from "@/lib/projects/errors";

const USER_A = "user-a";
const USER_B = "user-b";
const PROJECT = "project-1";

beforeEach(() => {
  store.rows = [];
  store.seq = 0;
  store.audit = [];
  store.owned = new Set([`${USER_A}:${PROJECT}`]);
});

describe("saveArtifact — each save is a NEW VERSION, priors retained (Open Q#2)", () => {
  it("saving twice yields v1 then v2", async () => {
    const first = await saveArtifact(USER_A, PROJECT, {
      kind: "prd",
      body: "# PRD v1",
    });
    expect(first.version).toBe(1);
    expect(first.isCurrent).toBe(true);

    const second = await saveArtifact(USER_A, PROJECT, {
      kind: "prd",
      body: "# PRD v2",
    });
    expect(second.version).toBe(2);
    expect(second.isCurrent).toBe(true);

    // The v1 ROW still exists — the save inserted, it did not overwrite.
    expect(store.rows).toHaveLength(2);
  });

  it("keeps the PRIOR version retrievable after an edit", async () => {
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "# PRD v1" });
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "# PRD v2" });

    const v1 = await getArtifactVersion(USER_A, PROJECT, "prd", 1);
    expect(v1?.body).toBe("# PRD v1");
    const v2 = await getArtifactVersion(USER_A, PROJECT, "prd", 2);
    expect(v2?.body).toBe("# PRD v2");
  });

  it("moves `isCurrent` onto the newest version only (exactly one current row)", async () => {
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "v1" });
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "v2" });
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "v3" });

    const current = store.rows.filter((r) => r.isCurrent);
    expect(current).toHaveLength(1);
    expect(current[0]!.version).toBe(3);

    const got = await getCurrentArtifact(USER_A, PROJECT, "prd");
    expect(got?.version).toBe(3);
    expect(got?.body).toBe("v3");
  });

  it("versions each logical artifact (projectId, kind, name) independently", async () => {
    await saveArtifact(USER_A, PROJECT, {
      kind: "feature",
      name: "projects-state",
      body: "A1",
    });
    await saveArtifact(USER_A, PROJECT, {
      kind: "feature",
      name: "projects-state",
      body: "A2",
    });
    // A DIFFERENT feature — its version counter starts at 1, not 3.
    const other = await saveArtifact(USER_A, PROJECT, {
      kind: "feature",
      name: "prd-chat",
      body: "B1",
    });
    expect(other.version).toBe(1);

    const a = await getCurrentArtifact(
      USER_A,
      PROJECT,
      "feature",
      "projects-state",
    );
    expect(a?.version).toBe(2);
  });

  it("returns the full history newest-first, WITHOUT bodies", async () => {
    await saveArtifact(USER_A, PROJECT, { kind: "vision", body: "v1" });
    await saveArtifact(USER_A, PROJECT, { kind: "vision", body: "v2" });
    await saveArtifact(USER_A, PROJECT, { kind: "vision", body: "v3" });

    const history = await getArtifactHistory(USER_A, PROJECT, "vision");
    expect(history.map((h) => h.version)).toEqual([3, 2, 1]);
    expect(history.map((h) => h.isCurrent)).toEqual([true, false, false]);
    // Bodies are omitted from history listings (they would be huge).
    expect(history[0]).not.toHaveProperty("body");
  });

  it("lists only the CURRENT version of each artifact", async () => {
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "prd-v1" });
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "prd-v2" });
    await saveArtifact(USER_A, PROJECT, { kind: "vision", body: "vision-v1" });
    await saveArtifact(USER_A, PROJECT, {
      kind: "agent",
      name: "frontend-engineer",
      body: "agent-v1",
    });

    const artifacts = await listArtifacts(USER_A, PROJECT);
    // 3 logical artifacts, not 4 rows.
    expect(artifacts).toHaveLength(3);
    expect(artifacts.map((a) => a.body).sort()).toEqual(
      ["agent-v1", "prd-v2", "vision-v1"].sort(),
    );
  });
});

describe("audit — every artifact save is recorded (Phase 3, PROJ-FR-04)", () => {
  it("writes ONE `artifact_saved` entry per save, with actor/action/details", async () => {
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "# v1" });
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "# v2" });

    expect(store.audit).toHaveLength(2);
    expect(store.audit[0]).toMatchObject({
      projectId: PROJECT,
      userId: USER_A, // the ACTOR
      action: "artifact_saved",
      details: { kind: "prd", name: "prd", version: 1 },
    });
    // The entry tracks the version that was actually written.
    expect(store.audit[1]).toMatchObject({
      action: "artifact_saved",
      details: { kind: "prd", name: "prd", version: 2 },
    });
    // The body is NEVER copied into the trail (SP-07 / size).
    expect(JSON.stringify(store.audit)).not.toContain("# v1");
  });

  it("records the audit row in the SAME transaction as the version insert", async () => {
    await saveArtifact(USER_A, PROJECT, {
      kind: "feature",
      name: "projects-state",
      body: "x",
    });
    // One version row, one audit row — they cannot diverge.
    expect(store.rows).toHaveLength(1);
    expect(store.audit).toHaveLength(1);
  });

  it("writes NO audit entry when the save is rejected", async () => {
    // Not the owner...
    await expect(
      saveArtifact(USER_B, PROJECT, { kind: "prd", body: "hijack" }),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
    // ...and invalid input.
    await expect(
      saveArtifact(USER_A, PROJECT, { kind: "feature", body: "no slug" }),
    ).rejects.toBeInstanceOf(InvalidArtifactError);

    expect(store.audit).toHaveLength(0);
  });
});

describe("per-user scoping — artifacts inherit the project's owner (Acceptance §7 #2)", () => {
  it("refuses to READ artifacts of a project the caller does not own", async () => {
    await saveArtifact(USER_A, PROJECT, { kind: "prd", body: "secret" });

    await expect(listArtifacts(USER_B, PROJECT)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(
      getCurrentArtifact(USER_B, PROJECT, "prd"),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(
      getArtifactHistory(USER_B, PROJECT, "prd"),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(
      getArtifactVersion(USER_B, PROJECT, "prd", 1),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  it("refuses to WRITE an artifact into a project the caller does not own", async () => {
    await expect(
      saveArtifact(USER_B, PROJECT, { kind: "prd", body: "hijack" }),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
    // Nothing was written.
    expect(store.rows).toHaveLength(0);
  });
});

describe("canonicalArtifactName — uniform (kind, name) addressing", () => {
  it("pins the singleton kinds to their canonical slug", () => {
    expect(canonicalArtifactName("prd")).toBe("prd");
    expect(canonicalArtifactName("vision")).toBe("product-vision");
    expect(canonicalArtifactName("vision", "product-vision")).toBe(
      "product-vision",
    );
  });

  it("rejects a mismatched name for a singleton kind", () => {
    expect(() => canonicalArtifactName("prd", "something-else")).toThrow(
      InvalidArtifactError,
    );
  });

  it("requires a slug for the many-per-project kinds", () => {
    expect(() => canonicalArtifactName("feature")).toThrow(
      InvalidArtifactError,
    );
    expect(() => canonicalArtifactName("agent")).toThrow(InvalidArtifactError);
  });

  it("accepts a kebab-case slug and rejects malformed ones", () => {
    expect(canonicalArtifactName("feature", "projects-state")).toBe(
      "projects-state",
    );
    for (const bad of [
      "Projects-State",
      "with space",
      "trailing-",
      "under_score",
      "",
    ]) {
      expect(() => canonicalArtifactName("feature", bad)).toThrow(
        InvalidArtifactError,
      );
    }
  });

  it("rejects an over-long body", async () => {
    await expect(
      saveArtifact(USER_A, PROJECT, {
        kind: "prd",
        body: "x".repeat(1_000_001),
      }),
    ).rejects.toBeInstanceOf(InvalidArtifactError);
  });
});
