import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Projects & State — Phase 1 API tests (PROJ-FR-01/02, Acceptance §7 #2).
 *
 * Verify every project endpoint is behind `requireUser()` (401 unauthenticated),
 * that reads/writes are scoped to the OWNING user (a foreign project is a 404,
 * never leaked), that input is validated, and that status changes are driven
 * through the state machine (illegal transitions -> 400 ILLEGAL_TRANSITION).
 *
 * `auth()` and Prisma are mocked — no SSO, no DB, no network.
 */

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

const db = vi.hoisted(() => ({
  create: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  deleteMany: vi.fn(),
  // Phase 3: create/update now also write an audit row, in the SAME transaction.
  auditCreate: vi.fn(),
}));
vi.mock("@/lib/db", () => {
  const project = {
    create: db.create,
    findMany: db.findMany,
    findFirst: db.findFirst,
    update: db.update,
    deleteMany: db.deleteMany,
  };
  const audit = { create: db.auditCreate };
  return {
    prisma: {
      project,
      audit,
      // Interactive transaction: the callback gets the same (fake) client, so the
      // project write and its audit row go through the very same mocks.
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ project, audit }),
    },
  };
});

import {
  GET as listProjectsRoute,
  POST as createProjectRoute,
} from "@/app/api/projects/route";
import {
  DELETE as deleteProjectRoute,
  GET as getProjectRoute,
  PATCH as patchProjectRoute,
} from "@/app/api/projects/[id]/route";

const USER_A = { user: { id: "user-a", email: "a@acme.com", isAdmin: false } };
const PROJECT_ID = "11111111-1111-1111-1111-111111111111";

function project(over: Record<string, unknown> = {}) {
  return {
    id: PROJECT_ID,
    userId: "user-a",
    title: "My project",
    status: "draft",
    errorMessage: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
}

function req(method: string, body?: unknown, raw = false): NextRequest {
  return new NextRequest(`http://localhost/api/projects/${PROJECT_ID}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined
      ? {}
      : { body: raw ? (body as string) : JSON.stringify(body) }),
  });
}

const ctx = (id = PROJECT_ID) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  authMock.mockReset();
  db.create.mockReset();
  db.findMany.mockReset();
  db.findFirst.mockReset();
  db.update.mockReset();
  db.deleteMany.mockReset();
  db.auditCreate.mockReset();
  db.auditCreate.mockResolvedValue({ id: "audit-1" });
});

describe("auth guard — every project endpoint requires a session", () => {
  beforeEach(() => authMock.mockResolvedValue(null));

  it("401s GET /api/projects", async () => {
    const res = await listProjectsRoute();
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("UNAUTHORIZED");
    expect(db.findMany).not.toHaveBeenCalled();
  });

  it("401s POST /api/projects", async () => {
    const res = await createProjectRoute(req("POST", { title: "x" }));
    expect(res.status).toBe(401);
    expect(db.create).not.toHaveBeenCalled();
  });

  it("401s GET /api/projects/:id", async () => {
    const res = await getProjectRoute(req("GET"), ctx());
    expect(res.status).toBe(401);
    expect(db.findFirst).not.toHaveBeenCalled();
  });

  it("401s PATCH /api/projects/:id", async () => {
    const res = await patchProjectRoute(
      req("PATCH", { status: "prd_ready" }),
      ctx(),
    );
    expect(res.status).toBe(401);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("401s DELETE /api/projects/:id", async () => {
    const res = await deleteProjectRoute(req("DELETE"), ctx());
    expect(res.status).toBe(401);
    expect(db.deleteMany).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects — create", () => {
  beforeEach(() => authMock.mockResolvedValue(USER_A));

  it("creates a project owned by the acting user, in status `draft`", async () => {
    db.create.mockResolvedValue(project());
    const res = await createProjectRoute(req("POST", { title: "My project" }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.project).toMatchObject({
      status: "draft",
      title: "My project",
    });
    expect(db.create).toHaveBeenCalledWith({
      data: { userId: "user-a", title: "My project", status: "draft" },
    });
  });

  it("trims the title", async () => {
    db.create.mockResolvedValue(project());
    await createProjectRoute(req("POST", { title: "  padded  " }));
    expect(db.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ title: "padded" }),
      }),
    );
  });

  it.each([
    ["missing title", {}],
    ["empty title", { title: "" }],
    ["whitespace-only title", { title: "   " }],
    ["non-string title", { title: 42 }],
    ["over-long title", { title: "x".repeat(201) }],
  ])("rejects %s with 400 and no DB write", async (_label, body) => {
    const res = await createProjectRoute(req("POST", body));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("BAD_REQUEST");
    expect(db.create).not.toHaveBeenCalled();
  });

  it("rejects a malformed JSON body (400)", async () => {
    const res = await createProjectRoute(req("POST", "{not json", true));
    expect(res.status).toBe(400);
    expect(db.create).not.toHaveBeenCalled();
  });
});

describe("GET /api/projects — list is scoped to the acting user", () => {
  it("queries ONLY the caller's projects", async () => {
    authMock.mockResolvedValue(USER_A);
    db.findMany.mockResolvedValue([project()]);
    const res = await listProjectsRoute();
    expect(res.status).toBe(200);
    expect((await res.json()).projects).toHaveLength(1);
    expect(db.findMany).toHaveBeenCalledWith({
      where: { userId: "user-a" },
      orderBy: { updatedAt: "desc" },
    });
  });
});

describe("GET /api/projects/:id — per-user scoping (Acceptance §7 #2)", () => {
  beforeEach(() => authMock.mockResolvedValue(USER_A));

  it("returns the project when owned by the caller", async () => {
    db.findFirst.mockResolvedValue(project());
    const res = await getProjectRoute(req("GET"), ctx());
    expect(res.status).toBe(200);
    expect((await res.json()).project.id).toBe(PROJECT_ID);
    // The ownership predicate is part of the query, not a post-filter.
    expect(db.findFirst).toHaveBeenCalledWith({
      where: { id: PROJECT_ID, userId: "user-a" },
    });
  });

  it("404s a project owned by another user (never leaked)", async () => {
    // Scoped query finds nothing because the row belongs to user B.
    db.findFirst.mockResolvedValue(null);
    const res = await getProjectRoute(req("GET"), ctx());
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("NOT_FOUND");
  });

  it("400s a non-UUID id without touching the DB", async () => {
    const res = await getProjectRoute(req("GET"), ctx("not-a-uuid"));
    expect(res.status).toBe(400);
    expect(db.findFirst).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/projects/:id — transitions go through the state machine", () => {
  beforeEach(() => authMock.mockResolvedValue(USER_A));

  it("applies a legal transition (draft -> prd_ready) and clears the error overlay", async () => {
    db.findFirst.mockResolvedValue(project({ status: "draft" }));
    db.update.mockResolvedValue(project({ status: "prd_ready" }));

    const res = await patchProjectRoute(
      req("PATCH", { status: "prd_ready" }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).project.status).toBe("prd_ready");
    expect(db.update).toHaveBeenCalledWith({
      where: { id: PROJECT_ID },
      data: { status: "prd_ready", errorMessage: null },
    });
  });

  it("rejects an ILLEGAL transition (draft -> complete) with 400 and no DB write", async () => {
    db.findFirst.mockResolvedValue(project({ status: "draft" }));
    const res = await patchProjectRoute(
      req("PATCH", { status: "complete" }),
      ctx(),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("ILLEGAL_TRANSITION");
    expect(db.update).not.toHaveBeenCalled();
  });

  it("rejects any transition out of terminal `complete`", async () => {
    db.findFirst.mockResolvedValue(project({ status: "complete" }));
    const res = await patchProjectRoute(
      req("PATCH", { status: "building" }),
      ctx(),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("ILLEGAL_TRANSITION");
    expect(db.update).not.toHaveBeenCalled();
  });

  it("rejects an unknown status value with 400 BAD_REQUEST", async () => {
    const res = await patchProjectRoute(
      req("PATCH", { status: "error" }),
      ctx(),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("BAD_REQUEST");
    expect(db.update).not.toHaveBeenCalled();
  });

  it("renames without a status change", async () => {
    db.findFirst.mockResolvedValue(project({ status: "building" }));
    db.update.mockResolvedValue(project({ title: "Renamed" }));
    const res = await patchProjectRoute(
      req("PATCH", { title: "Renamed" }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(db.update).toHaveBeenCalledWith({
      where: { id: PROJECT_ID },
      data: { title: "Renamed" },
    });
  });

  it("404s a PATCH against another user's project (no update issued)", async () => {
    db.findFirst.mockResolvedValue(null);
    const res = await patchProjectRoute(
      req("PATCH", { status: "prd_ready" }),
      ctx(),
    );
    expect(res.status).toBe(404);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("400s an empty patch body", async () => {
    const res = await patchProjectRoute(req("PATCH", {}), ctx());
    expect(res.status).toBe(400);
    expect(db.findFirst).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/projects/:id — scoped delete", () => {
  beforeEach(() => authMock.mockResolvedValue(USER_A));

  it("deletes the caller's own project (204) with an ownership-scoped where", async () => {
    db.deleteMany.mockResolvedValue({ count: 1 });
    const res = await deleteProjectRoute(req("DELETE"), ctx());
    expect(res.status).toBe(204);
    expect(db.deleteMany).toHaveBeenCalledWith({
      where: { id: PROJECT_ID, userId: "user-a" },
    });
  });

  it("404s when the project is missing or owned by another user", async () => {
    db.deleteMany.mockResolvedValue({ count: 0 });
    const res = await deleteProjectRoute(req("DELETE"), ctx());
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("NOT_FOUND");
  });
});
