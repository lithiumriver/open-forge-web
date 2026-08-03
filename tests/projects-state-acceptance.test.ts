import { NextRequest } from "next/server";
import { strFromU8, unzipSync } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Projects & State — ACCEPTANCE SUITE (feature §7, key scenarios §6).
 *
 * This file states the feature's acceptance criteria as executable assertions,
 * end to end through the real `lib/projects` code and the real route handlers.
 * The unit suites (projects-state-machine / projects-artifacts / projects-audit /
 * projects-export / *-api) cover the pieces; this one covers the CONTRACT:
 *
 *   1. Reload resumes at exactly the last checkpoint  (§7 #1/#2, PROJ-US-01)
 *   2. Per-user scoping is enforced everywhere        (§7 #1, key scenario #2)
 *   3. Export produces valid Markdown / a valid zip   (§7 #3)
 *   4. Every approval writes an audit entry           (§7 #4, SP-06)
 *
 * The DB is an in-memory fake (below) that behaves like the real one for the
 * queries `lib/projects` issues: it PERSISTS across a module reset, which is how
 * scenario 1 simulates a NEW SESSION with no in-memory carryover. Persistence
 * across a genuine reconnect to a real Postgres — Acceptance §7 #1's "survive
 * restarts" — is proven by the sibling live-DB suite
 * (`projects-state-acceptance.integration.test.ts`, gated on RUN_DB_TESTS).
 */

// ---------------------------------------------------------------------------
// In-memory stand-in for Prisma. Flat-equality `where`, `orderBy`, cursor
// paging, and the unique constraint the artifact versioning relies on — the
// exact surface `lib/projects` uses, and nothing more.
// ---------------------------------------------------------------------------

const store = vi.hoisted(() => {
  type Row = Record<string, unknown>;

  const tables: Record<"project" | "artifact" | "audit", Row[]> = {
    project: [],
    artifact: [],
    audit: [],
  };

  let seq = 0;
  /** UUID-shaped (the routes validate `:id` as a UUID) and monotonic. */
  const uuid = (): string => {
    seq += 1;
    return `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  };

  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, value]) => row[key] === value);

  const value = (row: Row, key: string): number | string => {
    const v = row[key];
    return v instanceof Date ? v.getTime() : (v as number | string);
  };

  const compare = (a: Row, b: Row, orderBy: unknown): number => {
    const terms = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
    for (const term of terms as Array<Record<string, "asc" | "desc">>) {
      for (const [key, dir] of Object.entries(term)) {
        const av = value(a, key);
        const bv = value(b, key);
        if (av === bv) continue;
        const sign = av > bv ? 1 : -1;
        return dir === "desc" ? -sign : sign;
      }
    }
    return 0;
  };

  const clone = <T>(row: T): T => ({ ...row });

  function select(row: Row, sel?: Record<string, boolean>): Row {
    if (!sel) return clone(row);
    return Object.fromEntries(
      Object.keys(sel)
        .filter((k) => sel[k])
        .map((k) => [k, row[k]]),
    );
  }

  type Args = {
    where?: Row;
    data?: Row;
    orderBy?: unknown;
    select?: Record<string, boolean>;
    take?: number;
    skip?: number;
    cursor?: { id: string };
  };

  function reader(table: "project" | "artifact" | "audit") {
    return {
      findFirst: async (args: Args = {}) => {
        const rows = tables[table]
          .filter((r) => matches(r, args.where))
          .sort((a, b) => compare(a, b, args.orderBy));
        return rows[0] ? select(rows[0], args.select) : null;
      },
      findMany: async (args: Args = {}) => {
        let rows = tables[table]
          .filter((r) => matches(r, args.where))
          .sort((a, b) => compare(a, b, args.orderBy));
        if (args.cursor) {
          const at = rows.findIndex((r) => r["id"] === args.cursor!.id);
          rows = at === -1 ? [] : rows.slice(at + (args.skip ?? 0));
        }
        if (args.take !== undefined) rows = rows.slice(0, args.take);
        return rows.map((r) => select(r, args.select));
      },
      count: async (args: Args = {}) =>
        tables[table].filter((r) => matches(r, args.where)).length,
    };
  }

  const prisma = {
    project: {
      ...reader("project"),
      create: async ({ data }: Args) => {
        const now = new Date();
        const row: Row = {
          id: uuid(),
          userId: data!["userId"],
          title: data!["title"],
          status: data!["status"] ?? "draft",
          errorMessage: null,
          createdAt: now,
          updatedAt: now,
        };
        tables.project.push(row);
        return clone(row);
      },
      update: async ({ where, data }: Args) => {
        const row = tables.project.find((r) => matches(r, where));
        if (!row)
          throw Object.assign(new Error("not found"), { code: "P2025" });
        Object.assign(row, data, { updatedAt: new Date() });
        return clone(row);
      },
      deleteMany: async ({ where }: Args) => {
        const keep = tables.project.filter((r) => !matches(r, where));
        const count = tables.project.length - keep.length;
        const gone = tables.project
          .filter((r) => matches(r, where))
          .map((r) => r["id"]);
        tables.project = keep;
        // `ON DELETE CASCADE` (schema.prisma) — artifacts and the trail go too.
        tables.artifact = tables.artifact.filter(
          (r) => !gone.includes(r["projectId"]),
        );
        tables.audit = tables.audit.filter(
          (r) => !gone.includes(r["projectId"]),
        );
        return { count };
      },
    },
    artifact: {
      ...reader("artifact"),
      create: async ({ data }: Args) => {
        // @@unique([projectId, kind, name, version]) — the concurrency guard.
        const clash = tables.artifact.some(
          (r) =>
            r["projectId"] === data!["projectId"] &&
            r["kind"] === data!["kind"] &&
            r["name"] === data!["name"] &&
            r["version"] === data!["version"],
        );
        if (clash) {
          throw Object.assign(new Error("unique violation"), { code: "P2002" });
        }
        const now = new Date();
        const row: Row = {
          id: uuid(),
          createdAt: now,
          updatedAt: now,
          ...data,
        };
        tables.artifact.push(row);
        return clone(row);
      },
      updateMany: async ({ where, data }: Args) => {
        const rows = tables.artifact.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
        return { count: rows.length };
      },
    },
    audit: {
      ...reader("audit"),
      create: async ({ data }: Args) => {
        const row: Row = {
          id: uuid(),
          projectId: data!["projectId"],
          userId: data!["userId"],
          action: data!["action"],
          details: data!["details"] ?? null,
          createdAt: new Date(),
        };
        tables.audit.push(row);
        return clone(row);
      },
    },
    // Interactive transaction: the callback runs against the same client, so the
    // action and its audit row go through the very same tables.
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      fn(prisma),
  };

  const reset = (): void => {
    tables.project = [];
    tables.artifact = [];
    tables.audit = [];
    seq = 0;
  };

  return { prisma, tables, reset };
});

vi.mock("@/lib/db", () => ({ prisma: store.prisma }));

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

import { GET as listProjectsRoute } from "@/app/api/projects/route";
import { GET as getProjectRoute } from "@/app/api/projects/[id]/route";
import { GET as auditRoute } from "@/app/api/projects/[id]/audit/route";
import { GET as exportRoute } from "@/app/api/projects/[id]/export/route";
import { GET as resumeRoute } from "@/app/api/projects/[id]/resume/route";
import { GET as artifactsRoute } from "@/app/api/projects/[id]/artifacts/route";
import { ProjectNotFoundError } from "@/lib/projects/errors";
import { saveArtifact, listArtifacts } from "@/lib/projects/artifacts";
import { recordAudit, listAudit } from "@/lib/projects/audit";
import {
  artifactPath,
  exportArtifactMarkdown,
  exportProjectZip,
  projectZipFilename,
} from "@/lib/projects/export";
import {
  createProject,
  listProjects,
  updateProject,
} from "@/lib/projects/repository";
import { resumeProject } from "@/lib/projects/resume";

const USER_A = "user-a";
const USER_B = "user-b";

const session = (id: string) => ({
  user: { id, email: `${id}@acme.com`, isAdmin: false },
});

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (url: string) => new NextRequest(`http://localhost${url}`);

beforeEach(() => {
  store.reset();
  authMock.mockReset();
  authMock.mockResolvedValue(session(USER_A));
});

/** A project advanced to `prd_ready` with a v2 PRD, a vision and a feature doc. */
async function seedProject(userId = USER_A) {
  const project = await createProject({ userId, title: "Forge Web" });
  await updateProject(userId, project.id, { status: "prd_ready" });
  await saveArtifact(userId, project.id, { kind: "prd", body: "# PRD v1" });
  await saveArtifact(userId, project.id, {
    kind: "prd",
    body: "# PRD v2 (current)",
  });
  await saveArtifact(userId, project.id, {
    kind: "vision",
    body: "# Product Vision",
  });
  await saveArtifact(userId, project.id, {
    kind: "feature",
    name: "projects-state",
    body: "# Projects & State",
  });
  return project;
}

// ===========================================================================
// Scenario 1 — a reload resumes at exactly the last checkpoint.
// (Acceptance §7 #1/#2; key scenario #1; PROJ-US-01)
// ===========================================================================

describe("Acceptance §7 #1/#2 — a reload resumes at the last checkpoint", () => {
  it("returns the persisted status, the CURRENT artifact versions, the error overlay and the legal next steps — from a NEW session", async () => {
    const project = await seedProject();

    // The step after `prd_ready` failed: an error overlay, not a state (Vision §10).
    await store.prisma.project.update({
      where: { id: project.id },
      data: { errorMessage: "Decomposition failed: rate limited" },
    });

    // ---- NEW SESSION -------------------------------------------------------
    // Drop every module instance: nothing the writes above left in memory can
    // be read back. Only what was PERSISTED survives, which is the whole point.
    vi.resetModules();
    const { resumeProject: freshResume } =
      await import("@/lib/projects/resume");

    const checkpoint = await freshResume(USER_A, project.id);

    // The checkpoint IS the persisted status.
    expect(checkpoint.status).toBe("prd_ready");
    expect(checkpoint.project.id).toBe(project.id);
    expect(checkpoint.project.title).toBe("Forge Web");
    // The pending error is surfaced so the user can retry.
    expect(checkpoint.errorMessage).toBe("Decomposition failed: rate limited");
    // Exactly the legal transitions out of `prd_ready` — the state machine's word.
    expect([...checkpoint.nextStatuses].sort()).toEqual(
      ["decomposed", "draft"].sort(),
    );

    // The CURRENT version of every artifact — three logical artifacts, not four rows.
    expect(checkpoint.artifacts).toHaveLength(3);
    const prd = checkpoint.artifacts.find((a) => a.kind === "prd");
    expect(prd!.version).toBe(2);
    expect(prd!.isCurrent).toBe(true);
    expect(prd!.body).toBe("# PRD v2 (current)"); // NOT the stale v1
    expect(checkpoint.artifacts.map((a) => a.kind).sort()).toEqual([
      "feature",
      "prd",
      "vision",
    ]);
    // Prior versions are retained, just not part of the checkpoint.
    expect(store.tables.artifact).toHaveLength(4);
  });

  it("advances the checkpoint with every legal transition, and refuses illegal ones", async () => {
    const project = await createProject({ userId: USER_A, title: "Lifecycle" });

    for (const to of ["prd_ready", "decomposed"] as const) {
      await updateProject(USER_A, project.id, { status: to });
      expect((await resumeProject(USER_A, project.id)).status).toBe(to);
    }

    // The build states are unreachable (scope removed): a jump to `agents_ready`
    // is illegal — `decomposed` is a terminal deliverable.
    await expect(
      updateProject(USER_A, project.id, { status: "agents_ready" }),
    ).rejects.toThrow(/Illegal project status transition/);
    expect((await resumeProject(USER_A, project.id)).status).toBe("decomposed");

    // A successful transition clears the error overlay: decomposed -> prd_ready.
    await store.prisma.project.update({
      where: { id: project.id },
      data: { errorMessage: "boom" },
    });
    await updateProject(USER_A, project.id, { status: "prd_ready" });
    const resumed = await resumeProject(USER_A, project.id);
    expect(resumed.errorMessage).toBeNull();
    expect([...resumed.nextStatuses].sort()).toEqual(["decomposed", "draft"]);
  });

  it("GET /api/projects/:id/resume returns that same checkpoint over HTTP", async () => {
    const project = await seedProject();

    const res = await resumeRoute(
      get(`/api/projects/${project.id}/resume`),
      ctx(project.id),
    );
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.status).toBe("prd_ready");
    expect(body.errorMessage).toBeNull();
    expect(body.nextStatuses).toContain("decomposed");
    expect(body.artifacts).toHaveLength(3);
    expect(
      body.artifacts.find((a: { kind: string }) => a.kind === "prd").body,
    ).toBe("# PRD v2 (current)");
  });
});

// ===========================================================================
// Scenario 2 — per-user scoping. B can neither read nor write A's project.
// (Acceptance §7 #1; key scenario #2)
// ===========================================================================

describe("Acceptance §7 #1 — only the owning user can reach a project", () => {
  it("refuses every lib-layer read/write for a non-owner, indistinguishably from missing", async () => {
    const project = await seedProject(USER_A);

    // Each of these is gated by `assertOwnedProject` (where: { id, userId }).
    await expect(resumeProject(USER_B, project.id)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(listArtifacts(USER_B, project.id)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(listAudit(USER_B, project.id)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(
      saveArtifact(USER_B, project.id, { kind: "prd", body: "# Hijacked" }),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(
      updateProject(USER_B, project.id, { status: "decomposed" }),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);

    // The refused write really did not happen.
    const still = await resumeProject(USER_A, project.id);
    expect(still.status).toBe("prd_ready");
    expect(still.artifacts.find((a) => a.kind === "prd")!.body).toBe(
      "# PRD v2 (current)",
    );

    // A project that genuinely does not exist raises the SAME error — so a
    // foreign project's existence is never disclosed.
    const missing = "00000000-0000-4000-8000-999999999999";
    await expect(resumeProject(USER_B, missing)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
  });

  it("B's listing never includes A's projects", async () => {
    await seedProject(USER_A);
    await createProject({ userId: USER_B, title: "B's own" });

    const mine = await listProjects(USER_B);
    expect(mine.map((p) => p.title)).toEqual(["B's own"]);

    authMock.mockResolvedValue(session(USER_B));
    const res = await listProjectsRoute();
    const body = await res.json();
    expect(body.projects.map((p: { title: string }) => p.title)).toEqual([
      "B's own",
    ]);
  });

  it("every project route 404s for a non-owner (project, resume, artifacts, export, audit)", async () => {
    const project = await seedProject(USER_A);
    const id = project.id;

    authMock.mockResolvedValue(session(USER_B));

    const responses = await Promise.all([
      getProjectRoute(get(`/api/projects/${id}`), ctx(id)),
      resumeRoute(get(`/api/projects/${id}/resume`), ctx(id)),
      artifactsRoute(get(`/api/projects/${id}/artifacts`), ctx(id)),
      exportRoute(get(`/api/projects/${id}/export?format=zip`), ctx(id)),
      auditRoute(get(`/api/projects/${id}/audit`), ctx(id)),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error.code).toBe("NOT_FOUND");
      // Nothing about A's project leaks through the error.
      expect(JSON.stringify(body)).not.toContain("Forge Web");
    }

    // A denied export records nothing — no bytes crossed, no trail written.
    expect(
      store.tables.audit.some((r) => r["action"] === "export_downloaded"),
    ).toBe(false);
  });

  it("requires a session at all (401 unauthenticated)", async () => {
    const project = await seedProject(USER_A);
    authMock.mockResolvedValue(null);

    const res = await resumeRoute(
      get(`/api/projects/${project.id}/resume`),
      ctx(project.id),
    );
    expect(res.status).toBe(401);
  });
});

// ===========================================================================
// Scenario 3 — export produces valid Markdown and a valid zip.
// (Acceptance §7 #3; PROJ-US-02)
// ===========================================================================

describe("Acceptance §7 #3 — export produces valid Markdown / a valid zip", () => {
  it("exports one artifact as VERBATIM Markdown under the right filename", async () => {
    const project = await seedProject();
    const artifacts = await listArtifacts(USER_A, project.id);
    const prd = artifacts.find((a) => a.kind === "prd")!;

    const file = exportArtifactMarkdown(prd);
    expect(file.filename).toBe("PRD.md");
    expect(file.contentType).toBe("text/markdown; charset=utf-8");
    // Byte for byte — the export is the stored body, not a re-render of it.
    expect(file.body).toBe("# PRD v2 (current)");
    expect(file.body).toBe(prd.body);
  });

  it("zips a MULTI-ARTIFACT project into a REAL zip that round-trips", async () => {
    const project = await seedProject();
    await saveArtifact(USER_A, project.id, {
      kind: "agent",
      name: "qa-test-engineer",
      body: "# QA agent",
    });

    const artifacts = await listArtifacts(USER_A, project.id);
    expect(artifacts).toHaveLength(4); // prd + vision + feature + agent

    const zip = exportProjectZip(artifacts);

    // It is a zip: the local-file-header magic `PK\x03\x04`.
    expect([...zip.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);

    // ...and it is a VALID one: unpack it and compare against the source rows.
    const unpacked = unzipSync(zip);
    expect(Object.keys(unpacked).sort()).toEqual(
      [
        ".claude/agents/qa-test-engineer.md",
        "docs/PRD.md",
        "docs/features/projects-state.md",
        "docs/product-vision.md",
      ].sort(),
    );
    for (const artifact of artifacts) {
      const path = artifactPath(artifact.kind, artifact.name);
      expect(strFromU8(unpacked[path]!)).toBe(artifact.body);
    }
    // The CURRENT version, never the superseded one.
    expect(strFromU8(unpacked["docs/PRD.md"]!)).toBe("# PRD v2 (current)");
    expect(strFromU8(unpacked["docs/PRD.md"]!)).not.toContain("v1");

    expect(projectZipFilename(project.title)).toBe("forge-web-docs.zip");
  });

  it("GET /api/projects/:id/export streams those bytes with download headers", async () => {
    const project = await seedProject();

    const zipRes = await exportRoute(
      get(`/api/projects/${project.id}/export?format=zip`),
      ctx(project.id),
    );
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    expect(zipRes.headers.get("content-disposition")).toBe(
      'attachment; filename="forge-web-docs.zip"',
    );

    const bytes = new Uint8Array(await zipRes.arrayBuffer());
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const unpacked = unzipSync(bytes);
    expect(strFromU8(unpacked["docs/PRD.md"]!)).toBe("# PRD v2 (current)");

    const mdRes = await exportRoute(
      get(`/api/projects/${project.id}/export?format=md&kind=prd`),
      ctx(project.id),
    );
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-disposition")).toBe(
      'attachment; filename="PRD.md"',
    );
    expect(await mdRes.text()).toBe("# PRD v2 (current)");

    // Both downloads are on the record (PROJ-FR-04).
    const downloads = store.tables.audit.filter(
      (r) => r["action"] === "export_downloaded",
    );
    expect(downloads.map((r) => r["details"])).toEqual([
      { format: "zip" },
      { format: "md", kind: "prd", name: "prd" },
    ]);
  });
});

// ===========================================================================
// Scenario 4 — every approval writes an audit entry (actor, action, timestamp).
// (Acceptance §7 #4; key scenario #4; SP-06)
// ===========================================================================

describe("Acceptance §7 #4 — the audit log records approvals and actions", () => {
  it("an APPROVAL writes an entry with actor, action, timestamp and what was approved", async () => {
    const project = await createProject({ userId: USER_A, title: "Approvals" });
    const prd = await saveArtifact(USER_A, project.id, {
      kind: "prd",
      body: "# PRD",
    });

    const before = Date.now();
    // EXACTLY the call a future approval checkpoint (PRD Chat / Pipeline / Build)
    // will make — this is the contract those features depend on.
    const entry = await recordAudit({
      projectId: project.id,
      userId: USER_A,
      action: "artifact_approved",
      details: { kind: prd.kind, name: prd.name, version: prd.version },
    });

    expect(entry.userId).toBe(USER_A); // WHO  — the actor
    expect(entry.action).toBe("artifact_approved"); // WHAT — the action
    expect(entry.createdAt).toBeInstanceOf(Date); // WHEN — a server timestamp
    expect(entry.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(entry.details).toEqual({ kind: "prd", name: "prd", version: 1 });
    expect(entry.projectId).toBe(project.id);

    // ...and it is readable back through the project's trail.
    const { entries } = await listAudit(USER_A, project.id);
    expect(entries.find((e) => e.action === "artifact_approved")).toBeDefined();
  });

  it("wires the ALREADY-LIVE actions transactionally: create, status_changed, artifact_saved", async () => {
    const project = await createProject({ userId: USER_A, title: "Wired" });
    await updateProject(USER_A, project.id, { status: "prd_ready" });
    await saveArtifact(USER_A, project.id, { kind: "prd", body: "# PRD v1" });
    // A title-only edit is not an auditable action.
    await updateProject(USER_A, project.id, { title: "Wired (renamed)" });

    const { entries } = await listAudit(USER_A, project.id, { order: "asc" });
    expect(entries.map((e) => e.action)).toEqual([
      "project_created",
      "status_changed",
      "artifact_saved",
    ]);
    expect(entries[1]!.details).toEqual({ from: "draft", to: "prd_ready" });
    expect(entries[2]!.details).toEqual({
      kind: "prd",
      name: "prd",
      version: 1,
    });
    expect(entries.every((e) => e.userId === USER_A)).toBe(true);

    // The Markdown body never reaches the trail (SP-07 / size).
    expect(JSON.stringify(entries)).not.toContain("# PRD v1");

    // An ILLEGAL transition writes nothing — it never happened.
    await expect(
      updateProject(USER_A, project.id, { status: "complete" }),
    ).rejects.toThrow();
    expect((await listAudit(USER_A, project.id)).entries).toHaveLength(3);
  });

  it("is APPEND-ONLY: a later action adds a row and leaves the earlier ones untouched", async () => {
    const project = await createProject({ userId: USER_A, title: "Append" });
    await saveArtifact(USER_A, project.id, { kind: "prd", body: "# v1" });

    const before = (await listAudit(USER_A, project.id, { order: "asc" }))
      .entries;
    const snapshot = JSON.stringify(before);
    expect(before).toHaveLength(2);

    await saveArtifact(USER_A, project.id, { kind: "prd", body: "# v2" });
    await recordAudit({
      projectId: project.id,
      userId: USER_A,
      action: "artifact_approved",
      details: { kind: "prd", name: "prd", version: 2 },
    });

    const after = (await listAudit(USER_A, project.id, { order: "asc" }))
      .entries;
    expect(after).toHaveLength(4);
    // The prior rows are bit-for-bit what they were: nothing was rewritten.
    expect(JSON.stringify(after.slice(0, 2))).toBe(snapshot);
    expect(after[2]!.details).toEqual({ kind: "prd", name: "prd", version: 2 });
    expect(after[3]!.action).toBe("artifact_approved");

    // Newest-first by default — the audit view opens on the latest activity.
    const desc = (await listAudit(USER_A, project.id)).entries;
    expect(desc[0]!.action).toBe("artifact_approved");
  });

  it("serves the trail over HTTP to the owner only", async () => {
    const project = await createProject({ userId: USER_A, title: "Trail" });
    await updateProject(USER_A, project.id, { status: "prd_ready" });

    const res = await auditRoute(
      get(`/api/projects/${project.id}/audit?order=asc`),
      ctx(project.id),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entries.map((e: { action: string }) => e.action)).toEqual([
      "project_created",
      "status_changed",
    ]);
    // actor + action + timestamp, on every row.
    for (const entry of body.entries) {
      expect(entry.userId).toBe(USER_A);
      expect(typeof entry.action).toBe("string");
      expect(Number.isNaN(Date.parse(entry.createdAt))).toBe(false);
    }
    expect(body.nextCursor).toBeNull();
  });
});
