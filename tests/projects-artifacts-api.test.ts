import { unzipSync } from "fflate";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Projects & State — Phase 2 API tests: artifacts, resume, export.
 *
 * Verifies every Phase 2 endpoint is behind `requireUser()` (401), that the
 * project lookup is OWNER-SCOPED so another user's artifacts/checkpoint/export
 * are a 404 and never leak (Acceptance §7 #2), that saves create new versions,
 * that resume returns the full checkpoint (PROJ-FR-02), and that downloads carry
 * the right Content-Type/Content-Disposition (PROJ-FR-03).
 *
 * `auth()` and Prisma are mocked — no SSO, no DB, no network.
 */

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

const db = vi.hoisted(() => ({
  projectFindFirst: vi.fn(),
  artifactFindFirst: vi.fn(),
  artifactFindMany: vi.fn(),
  artifactUpdateMany: vi.fn(),
  artifactCreate: vi.fn(),
  // Phase 3: a save records `artifact_saved` (in-transaction) and a successful
  // export records `export_downloaded` (no transaction — a download is a read).
  auditCreate: vi.fn(),
}));
vi.mock("@/lib/db", () => {
  const artifact = {
    findFirst: db.artifactFindFirst,
    findMany: db.artifactFindMany,
    updateMany: db.artifactUpdateMany,
    create: db.artifactCreate,
  };
  const audit = { create: db.auditCreate };
  return {
    prisma: {
      project: { findFirst: db.projectFindFirst },
      artifact,
      audit,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ artifact, audit }),
    },
  };
});

import { GET as exportRoute } from "@/app/api/projects/[id]/export/route";
import { GET as resumeRoute } from "@/app/api/projects/[id]/resume/route";
import {
  GET as listArtifactsRoute,
  POST as saveArtifactRoute,
} from "@/app/api/projects/[id]/artifacts/route";
import { GET as getArtifactRoute } from "@/app/api/projects/[id]/artifacts/[kind]/[name]/route";
import { GET as versionsRoute } from "@/app/api/projects/[id]/artifacts/[kind]/[name]/versions/route";

const USER_A = { user: { id: "user-a", email: "a@acme.com", isAdmin: false } };
const PROJECT_ID = "11111111-1111-1111-1111-111111111111";

const projectRow = (over: Record<string, unknown> = {}) => ({
  id: PROJECT_ID,
  userId: "user-a",
  title: "Forge Web",
  status: "prd_ready",
  errorMessage: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z"),
  ...over,
});

const artifactRow = (over: Record<string, unknown> = {}) => ({
  id: "artifact-1",
  projectId: PROJECT_ID,
  kind: "prd",
  name: "prd",
  body: "# PRD\nBody.\n",
  version: 1,
  isCurrent: true,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  ...over,
});

function req(url: string, method = "GET", body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const idCtx = (id = PROJECT_ID) => ({ params: Promise.resolve({ id }) });
const artifactCtx = (kind: string, name: string, id = PROJECT_ID) => ({
  params: Promise.resolve({ id, kind, name }),
});

beforeEach(() => {
  vi.clearAllMocks();
  authMock.mockResolvedValue(USER_A);
  db.projectFindFirst.mockResolvedValue(projectRow());
  db.auditCreate.mockResolvedValue({ id: "audit-1" });
});

describe("auth guard — every Phase 2 endpoint requires a session", () => {
  beforeEach(() => authMock.mockResolvedValue(null));

  it("401s each artifact/resume/export endpoint without touching the DB", async () => {
    const responses = await Promise.all([
      listArtifactsRoute(req(`/api/projects/${PROJECT_ID}/artifacts`), idCtx()),
      saveArtifactRoute(
        req(`/api/projects/${PROJECT_ID}/artifacts`, "POST", {
          kind: "prd",
          body: "x",
        }),
        idCtx(),
      ),
      getArtifactRoute(
        req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd`),
        artifactCtx("prd", "prd"),
      ),
      versionsRoute(
        req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd/versions`),
        artifactCtx("prd", "prd"),
      ),
      resumeRoute(req(`/api/projects/${PROJECT_ID}/resume`), idCtx()),
      exportRoute(req(`/api/projects/${PROJECT_ID}/export`), idCtx()),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(401);
    }
    expect(db.projectFindFirst).not.toHaveBeenCalled();
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });
});

describe("per-user scoping — a foreign project's artifacts are a 404 (§7 #2)", () => {
  beforeEach(() => {
    // The owner-scoped project lookup finds nothing: the row belongs to user B.
    db.projectFindFirst.mockResolvedValue(null);
  });

  it("404s list / get / history / resume / export, and never writes", async () => {
    const responses = await Promise.all([
      listArtifactsRoute(req(`/api/projects/${PROJECT_ID}/artifacts`), idCtx()),
      getArtifactRoute(
        req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd`),
        artifactCtx("prd", "prd"),
      ),
      versionsRoute(
        req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd/versions`),
        artifactCtx("prd", "prd"),
      ),
      resumeRoute(req(`/api/projects/${PROJECT_ID}/resume`), idCtx()),
      exportRoute(
        req(`/api/projects/${PROJECT_ID}/export?format=zip`),
        idCtx(),
      ),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(404);
      expect((await res.json()).error.code).toBe("NOT_FOUND");
    }
  });

  it("404s a SAVE into a foreign project (no artifact written)", async () => {
    const res = await saveArtifactRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts`, "POST", {
        kind: "prd",
        body: "hijack",
      }),
      idCtx(),
    );
    expect(res.status).toBe(404);
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });

  it("scopes the project lookup by userId IN THE QUERY, not after the fact", async () => {
    await listArtifactsRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts`),
      idCtx(),
    );
    expect(db.projectFindFirst).toHaveBeenCalledWith({
      where: { id: PROJECT_ID, userId: "user-a" },
    });
  });
});

describe("POST /api/projects/:id/artifacts — save a new version", () => {
  it("creates version 1 for a first save", async () => {
    db.artifactFindFirst.mockResolvedValue(null); // no head yet
    db.artifactUpdateMany.mockResolvedValue({ count: 0 });
    db.artifactCreate.mockResolvedValue(artifactRow());

    const res = await saveArtifactRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts`, "POST", {
        kind: "prd",
        body: "# PRD\nBody.\n",
      }),
      idCtx(),
    );

    expect(res.status).toBe(201);
    expect((await res.json()).artifact.version).toBe(1);
    expect(db.artifactCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        projectId: PROJECT_ID,
        kind: "prd",
        name: "prd",
        version: 1,
        isCurrent: true,
      }),
    });
  });

  it("creates version 3 when version 2 is the current head (increments)", async () => {
    db.artifactFindFirst.mockResolvedValue({ version: 2 });
    db.artifactUpdateMany.mockResolvedValue({ count: 1 });
    db.artifactCreate.mockResolvedValue(artifactRow({ version: 3 }));

    const res = await saveArtifactRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts`, "POST", {
        kind: "prd",
        body: "# PRD v3",
      }),
      idCtx(),
    );

    expect(res.status).toBe(201);
    expect(db.artifactCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ version: 3, isCurrent: true }),
    });
    // The previous current version was demoted, not deleted.
    expect(db.artifactUpdateMany).toHaveBeenCalledWith({
      where: {
        projectId: PROJECT_ID,
        kind: "prd",
        name: "prd",
        isCurrent: true,
      },
      data: { isCurrent: false },
    });
  });

  it.each([
    ["missing kind", { body: "x" }],
    ["missing body", { kind: "prd" }],
    ["unknown kind", { kind: "nope", body: "x" }],
    ["non-string body", { kind: "prd", body: 42 }],
    ["feature without a name", { kind: "feature", body: "x" }],
    ["bad slug", { kind: "feature", name: "Not A Slug", body: "x" }],
  ])("400s %s with no DB write", async (_label, payload) => {
    const res = await saveArtifactRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts`, "POST", payload),
      idCtx(),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("BAD_REQUEST");
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });
});

describe("GET artifact — current version and prior versions", () => {
  it("returns the current version by default", async () => {
    db.artifactFindFirst.mockResolvedValue(artifactRow({ version: 2 }));
    const res = await getArtifactRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd`),
      artifactCtx("prd", "prd"),
    );
    expect(res.status).toBe(200);
    expect(db.artifactFindFirst).toHaveBeenCalledWith({
      where: {
        projectId: PROJECT_ID,
        kind: "prd",
        name: "prd",
        isCurrent: true,
      },
    });
  });

  it("returns a specific PRIOR version with ?version=1", async () => {
    db.artifactFindFirst.mockResolvedValue(artifactRow({ version: 1 }));
    const res = await getArtifactRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd?version=1`),
      artifactCtx("prd", "prd"),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).artifact.version).toBe(1);
    expect(db.artifactFindFirst).toHaveBeenCalledWith({
      where: { projectId: PROJECT_ID, kind: "prd", name: "prd", version: 1 },
    });
  });

  it("404s an artifact that was never saved", async () => {
    db.artifactFindFirst.mockResolvedValue(null);
    const res = await getArtifactRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd`),
      artifactCtx("prd", "prd"),
    );
    expect(res.status).toBe(404);
  });

  it("400s a bad ?version=", async () => {
    const res = await getArtifactRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd?version=zero`),
      artifactCtx("prd", "prd"),
    );
    expect(res.status).toBe(400);
  });

  it("lists the version history newest-first", async () => {
    db.artifactFindMany.mockResolvedValue([
      { version: 2, isCurrent: true },
      { version: 1, isCurrent: false },
    ]);
    const res = await versionsRoute(
      req(`/api/projects/${PROJECT_ID}/artifacts/prd/prd/versions`),
      artifactCtx("prd", "prd"),
    );
    expect(res.status).toBe(200);
    expect(
      (await res.json()).versions.map((v: { version: number }) => v.version),
    ).toEqual([2, 1]);
  });
});

describe("GET /api/projects/:id/resume — last checkpoint (PROJ-FR-02)", () => {
  it("returns the project, its status, its current artifacts, and legal next steps", async () => {
    db.projectFindFirst.mockResolvedValue(projectRow({ status: "decomposed" }));
    db.artifactFindMany.mockResolvedValue([
      artifactRow({ kind: "prd", name: "prd", version: 2 }),
      artifactRow({ id: "a2", kind: "vision", name: "product-vision" }),
    ]);

    const res = await resumeRoute(
      req(`/api/projects/${PROJECT_ID}/resume`),
      idCtx(),
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    // The checkpoint IS the persisted status — a new session lands here.
    expect(body.status).toBe("decomposed");
    expect(body.project.id).toBe(PROJECT_ID);
    expect(body.errorMessage).toBeNull();
    // Only current artifact versions.
    expect(body.artifacts).toHaveLength(2);
    // Legal next steps come from the state machine, not the client.
    expect(body.nextStatuses).toEqual(["prd_ready"]);
    expect(db.artifactFindMany).toHaveBeenCalledWith({
      where: { projectId: PROJECT_ID, isCurrent: true },
      orderBy: [{ kind: "asc" }, { name: "asc" }],
    });
  });

  it("surfaces the pending error overlay so the user can retry", async () => {
    db.projectFindFirst.mockResolvedValue(
      projectRow({ status: "building", errorMessage: "Build step failed" }),
    );
    db.artifactFindMany.mockResolvedValue([]);

    const res = await resumeRoute(
      req(`/api/projects/${PROJECT_ID}/resume`),
      idCtx(),
    );
    const body = await res.json();
    expect(body.status).toBe("building");
    expect(body.errorMessage).toBe("Build step failed");
  });
});

describe("GET /api/projects/:id/export — Markdown + zip (PROJ-FR-03)", () => {
  it("downloads a single artifact as Markdown with the right headers", async () => {
    const body = "# PRD\nVerbatim body.\n";
    db.artifactFindFirst.mockResolvedValue(artifactRow({ body }));

    const res = await exportRoute(
      req(`/api/projects/${PROJECT_ID}/export?format=md&kind=prd`),
      idCtx(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8",
    );
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="PRD.md"',
    );
    expect(await res.text()).toBe(body);
  });

  it("downloads the project docs as a VALID zip with the right headers", async () => {
    db.artifactFindMany.mockResolvedValue([
      artifactRow({ kind: "prd", name: "prd", body: "# PRD\n" }),
      artifactRow({
        id: "a2",
        kind: "feature",
        name: "projects-state",
        body: "# Feature\n",
      }),
    ]);

    const res = await exportRoute(
      req(`/api/projects/${PROJECT_ID}/export?format=zip`),
      idCtx(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    // Project title "Forge Web" -> forge-web-docs.zip
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="forge-web-docs.zip"',
    );

    // The response body really is a zip a standard reader can open.
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(Object.keys(unzipSync(bytes)).sort()).toEqual([
      "docs/PRD.md",
      "docs/features/projects-state.md",
    ]);
  });

  it("defaults to the zip format", async () => {
    db.artifactFindMany.mockResolvedValue([]);
    const res = await exportRoute(
      req(`/api/projects/${PROJECT_ID}/export`),
      idCtx(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
  });

  it("400s an unknown format and a md export without a kind", async () => {
    const bad = await exportRoute(
      req(`/api/projects/${PROJECT_ID}/export?format=pdf`),
      idCtx(),
    );
    expect(bad.status).toBe(400);

    const noKind = await exportRoute(
      req(`/api/projects/${PROJECT_ID}/export?format=md`),
      idCtx(),
    );
    expect(noKind.status).toBe(400);
  });

  it("404s a md export of an artifact that does not exist", async () => {
    db.artifactFindFirst.mockResolvedValue(null);
    const res = await exportRoute(
      req(`/api/projects/${PROJECT_ID}/export?format=md&kind=vision`),
      idCtx(),
    );
    expect(res.status).toBe(404);
  });
});
