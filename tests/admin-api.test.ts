import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Access & Admin — Phase 3 admin API tests (ADMIN-FR-03 / Acceptance §7 #3).
 *
 * Verify the admin endpoints are behind `requireAdmin` (401 unauth, 403
 * non-admin), that the usage rollup joins each user's limit + over-limit status,
 * and that the limit-setter validates its input. `auth()` and Prisma are mocked
 * so no SSO / DB is touched.
 */

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

const db = vi.hoisted(() => ({
  groupBy: vi.fn(),
  findMany: vi.fn(),
  update: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    usage: { groupBy: db.groupBy },
    user: { findMany: db.findMany, update: db.update },
  },
}));

import { GET as getUsage } from "@/app/api/admin/usage/route";
import { PATCH as patchLimit } from "@/app/api/admin/users/[id]/limit/route";

const ADMIN = {
  user: { id: "admin1", email: "admin@acme.com", isAdmin: true },
};
const REGULAR = { user: { id: "u1", email: "u1@acme.com", isAdmin: false } };
const USER_ID = "11111111-1111-1111-1111-111111111111";

function patchReq(body: unknown, raw = false): NextRequest {
  return new NextRequest(`http://localhost/api/admin/users/${USER_ID}/limit`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

function patchCtx(id = USER_ID) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  authMock.mockReset();
  db.groupBy.mockReset();
  db.findMany.mockReset();
  db.update.mockReset();
});

describe("GET /api/admin/usage — auth guard", () => {
  it("401s an unauthenticated caller", async () => {
    authMock.mockResolvedValue(null);
    const res = await getUsage();
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("UNAUTHORIZED");
  });

  it("403s an authenticated non-admin", async () => {
    authMock.mockResolvedValue(REGULAR);
    const res = await getUsage();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("FORBIDDEN");
  });

  it("returns a per-user rollup with limit + over-limit status for an admin", async () => {
    authMock.mockResolvedValue(ADMIN);
    // One user over their cap, one with no cap.
    db.groupBy.mockResolvedValue([
      { userId: "a", _count: { _all: 2 }, _sum: { totalTokens: 1500 } },
      { userId: "b", _count: { _all: 1 }, _sum: { totalTokens: 300 } },
    ]);
    // findMany is called twice: once by getUsageForAllUsers (id/email/name),
    // once by getUsageWithLimits (id/monthlyTokenLimit). Return a superset row.
    db.findMany.mockResolvedValue([
      { id: "a", email: "a@acme.com", name: "Ann", monthlyTokenLimit: 1000 },
      { id: "b", email: "b@acme.com", name: null, monthlyTokenLimit: null },
    ]);

    const res = await getUsage();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.period).toBe("calendar-month-to-date");
    expect(typeof body.since).toBe("string");

    const a = body.users.find((u: { userId: string }) => u.userId === "a");
    const b = body.users.find((u: { userId: string }) => u.userId === "b");
    expect(a).toMatchObject({ limit: 1000, remaining: 0, overLimit: true });
    expect(a.totals.totalTokens).toBe(1500);
    expect(b).toMatchObject({ limit: null, remaining: null, overLimit: false });
  });
});

describe("PATCH /api/admin/users/:id/limit — auth guard", () => {
  it("401s an unauthenticated caller", async () => {
    authMock.mockResolvedValue(null);
    const res = await patchLimit(patchReq({ limit: 100 }), patchCtx());
    expect(res.status).toBe(401);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("403s an authenticated non-admin", async () => {
    authMock.mockResolvedValue(REGULAR);
    const res = await patchLimit(patchReq({ limit: 100 }), patchCtx());
    expect(res.status).toBe(403);
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/admin/users/:id/limit — validation (admin)", () => {
  beforeEach(() => authMock.mockResolvedValue(ADMIN));

  it("sets a non-negative integer limit and returns the updated record", async () => {
    db.update.mockResolvedValue({
      id: USER_ID,
      email: "u@acme.com",
      name: "U",
      isAdmin: false,
      monthlyTokenLimit: 5000,
    });
    const res = await patchLimit(patchReq({ limit: 5000 }), patchCtx());
    expect(res.status).toBe(200);
    expect((await res.json()).user.monthlyTokenLimit).toBe(5000);
    expect(db.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: USER_ID },
        data: { monthlyTokenLimit: 5000 },
      }),
    );
  });

  it("clears the limit when given null", async () => {
    db.update.mockResolvedValue({
      id: USER_ID,
      email: "u@acme.com",
      name: "U",
      isAdmin: false,
      monthlyTokenLimit: null,
    });
    const res = await patchLimit(patchReq({ limit: null }), patchCtx());
    expect(res.status).toBe(200);
    expect((await res.json()).user.monthlyTokenLimit).toBeNull();
    expect(db.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { monthlyTokenLimit: null } }),
    );
  });

  it("rejects a negative limit (400) without touching the DB", async () => {
    const res = await patchLimit(patchReq({ limit: -5 }), patchCtx());
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("BAD_REQUEST");
    expect(db.update).not.toHaveBeenCalled();
  });

  it("rejects a non-integer limit (400)", async () => {
    const res = await patchLimit(patchReq({ limit: 1.5 }), patchCtx());
    expect(res.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("rejects a missing `limit` field (400)", async () => {
    const res = await patchLimit(patchReq({ foo: 1 }), patchCtx());
    expect(res.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("rejects a malformed JSON body (400)", async () => {
    const res = await patchLimit(patchReq("{not json", true), patchCtx());
    expect(res.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("rejects an invalid (non-UUID) user id (400)", async () => {
    const res = await patchLimit(
      patchReq({ limit: 10 }),
      patchCtx("not-a-uuid"),
    );
    expect(res.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });
});
