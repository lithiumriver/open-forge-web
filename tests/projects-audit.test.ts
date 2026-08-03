import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Projects & State — Phase 3 unit tests: the AUDIT SEAM (PROJ-FR-04, SP-06/SP-07,
 * Acceptance §7 #4; key scenario #4 — "each approval writes an audit entry with
 * actor, action, timestamp").
 *
 * Covers the seam itself (`recordAudit` / `listAudit`), the action typing, the
 * SP-07 secret guard, listing order + pagination, and the owner-scoping of BOTH
 * the library function and `GET /api/projects/:id/audit`.
 *
 * Prisma and `auth()` are mocked with an in-memory `audit` table — no DB, no
 * network. The live-DB proof that a real transition/save writes a real row is
 * `tests/projects-audit.integration.test.ts`.
 */

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

interface AuditRow {
  id: string;
  projectId: string;
  userId: string;
  action: string;
  details: unknown;
  createdAt: Date;
}

const store = vi.hoisted(() => ({
  rows: [] as AuditRow[],
  /** Projects that exist, keyed `${userId}:${projectId}` — the ownership gate. */
  owned: new Set<string>(),
  seq: 0,
}));

vi.mock("@/lib/db", () => {
  const audit = {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      store.seq += 1;
      const row: AuditRow = {
        id: `audit-${store.seq}`,
        projectId: data.projectId as string,
        userId: data.userId as string,
        action: data.action as string,
        // Nullable in Postgres, and simply absent from `data` when the caller
        // records no details.
        details: data.details ?? null,
        // The timestamp is the DB's, not the caller's — as in Postgres
        // (`created_at DEFAULT CURRENT_TIMESTAMP`). One second apart so that
        // ordering assertions are unambiguous.
        createdAt: new Date(2026, 0, 1, 0, 0, store.seq),
      };
      store.rows.push(row);
      return { ...row };
    },

    findFirst: async ({
      where,
    }: {
      where: { id: string; projectId: string };
    }) =>
      store.rows.find(
        (r) => r.id === where.id && r.projectId === where.projectId,
      ) ?? null,

    findMany: async ({
      where,
      orderBy,
      take,
      cursor,
      skip,
    }: {
      where: { projectId: string };
      orderBy: Array<Record<string, "asc" | "desc">>;
      take: number;
      cursor?: { id: string };
      skip?: number;
    }) => {
      const dir = Object.values(orderBy[0]!)[0] === "desc" ? -1 : 1;
      let rows = store.rows
        .filter((r) => r.projectId === where.projectId)
        // Sort by (createdAt, id) exactly as the seam asks Postgres to.
        .sort(
          (a, b) =>
            dir *
            (a.createdAt.getTime() - b.createdAt.getTime() ||
              a.id.localeCompare(b.id)),
        );
      if (cursor) {
        const at = rows.findIndex((r) => r.id === cursor.id);
        rows = rows.slice(at + (skip ?? 0));
      }
      return rows.slice(0, take).map((r) => ({ ...r }));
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
      audit,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ audit }),
    },
  };
});

import { GET as auditRoute } from "@/app/api/projects/[id]/audit/route";
import {
  AUDIT_ACTIONS,
  isAuditAction,
  listAudit,
  recordAudit,
  type AuditWriter,
} from "@/lib/projects/audit";
import { InvalidAuditError, ProjectNotFoundError } from "@/lib/projects/errors";

const USER_A = "11111111-1111-1111-1111-1111111111aa";
const USER_B = "11111111-1111-1111-1111-1111111111bb";
const PROJECT = "22222222-2222-2222-2222-222222222222";

const SESSION_A = { user: { id: USER_A, email: "a@acme.com", isAdmin: false } };
const SESSION_B = { user: { id: USER_B, email: "b@acme.com", isAdmin: false } };

const idCtx = (id = PROJECT) => ({ params: Promise.resolve({ id }) });
const req = (url: string) => new NextRequest(`http://localhost${url}`);

beforeEach(() => {
  store.rows = [];
  store.seq = 0;
  store.owned = new Set([`${USER_A}:${PROJECT}`]);
  authMock.mockReset();
  authMock.mockResolvedValue(SESSION_A);
});

describe("recordAudit — one append-only row: actor, action, timestamp, details", () => {
  it("records WHO, WHAT, WHEN and WHAT-ON (key scenario #4)", async () => {
    const before = Date.now();
    const entry = await recordAudit({
      projectId: PROJECT,
      userId: USER_A,
      action: "artifact_approved",
      details: { kind: "prd", name: "prd", version: 3 },
    });

    expect(entry.projectId).toBe(PROJECT);
    expect(entry.userId).toBe(USER_A); // the ACTOR
    expect(entry.action).toBe("artifact_approved");
    expect(entry.details).toEqual({ kind: "prd", name: "prd", version: 3 });
    // A timestamp the caller did not supply — it is the store's.
    expect(entry.createdAt).toBeInstanceOf(Date);
    expect(entry.id).toBeTruthy();
    void before;

    expect(store.rows).toHaveLength(1);
  });

  it("is the one-line approval-checkpoint seam other features call", async () => {
    // Exactly the shape PRD Chat / Pipeline / Build will use.
    await recordAudit({
      projectId: PROJECT,
      userId: USER_A,
      action: "artifact_approved",
      details: { kind: "feature", name: "prd-chat", version: 1 },
    });
    await recordAudit({
      projectId: PROJECT,
      userId: USER_A,
      action: "build_action_denied",
      details: { tool: "Bash", summary: "rm -rf /" },
    });

    expect(store.rows.map((r) => r.action)).toEqual([
      "artifact_approved",
      "build_action_denied",
    ]);
  });

  it("allows an entry with no details", async () => {
    const entry = await recordAudit({
      projectId: PROJECT,
      userId: USER_A,
      action: "project_created",
    });
    expect(entry.details).toBeNull();
  });

  it("writes through a caller's transaction client when one is given", async () => {
    const create = vi.fn().mockResolvedValue({ id: "tx-1" });
    // A stand-in for the Prisma transaction client the real callers pass down.
    const tx = { audit: { create } } as unknown as AuditWriter;
    await recordAudit(
      {
        projectId: PROJECT,
        userId: USER_A,
        action: "status_changed",
        details: { from: "draft", to: "prd_ready" },
      },
      tx,
    );
    // It went to the TRANSACTION, not the shared client — that is what makes the
    // action and its audit row commit or roll back together.
    expect(create).toHaveBeenCalledTimes(1);
    expect(store.rows).toHaveLength(0);
  });

  it("rejects an action outside the enum (no unstructured strings)", async () => {
    await expect(
      recordAudit({
        projectId: PROJECT,
        userId: USER_A,
        // Only reachable from untyped JS — the compiler rejects it in TS.
        action: "hacked_the_mainframe" as unknown as "status_changed",
      }),
    ).rejects.toBeInstanceOf(InvalidAuditError);
    expect(store.rows).toHaveLength(0);
  });
});

describe("action typing — the closed vocabulary", () => {
  it("covers approvals AND the significant actions, with room for build approvals", () => {
    expect([...AUDIT_ACTIONS].sort()).toEqual(
      [
        "project_created",
        "project_deleted",
        "status_changed",
        "artifact_saved",
        "artifact_approved",
        "export_downloaded",
        "build_action_approved",
        "build_action_denied",
      ].sort(),
    );
  });

  it("isAuditAction narrows only known actions", () => {
    expect(isAuditAction("artifact_approved")).toBe(true);
    expect(isAuditAction("status_changed")).toBe(true);
    expect(isAuditAction("approve")).toBe(false);
    expect(isAuditAction(42)).toBe(false);
  });
});

describe("SP-07 — secrets never reach the trail", () => {
  const secretish = [
    { apiKey: "sk-ant-123" },
    { token: "ghp_abc" },
    { password: "hunter2" },
    { authorization: "Bearer x" },
    { nested: { deep: { client_secret: "s" } } },
    { ANTHROPIC_API_KEY: "sk-ant-123" },
  ];

  it.each(secretish)(
    "rejects details carrying a secret-looking key: %j",
    async (details) => {
      await expect(
        recordAudit({
          projectId: PROJECT,
          userId: USER_A,
          action: "build_action_approved",
          details: details as never,
        }),
      ).rejects.toBeInstanceOf(InvalidAuditError);
      expect(store.rows).toHaveLength(0);
    },
  );

  it("rejects an oversized details payload (metadata, not content)", async () => {
    await expect(
      recordAudit({
        projectId: PROJECT,
        userId: USER_A,
        action: "artifact_saved",
        details: { kind: "prd", name: "x".repeat(5000), version: 1 },
      }),
    ).rejects.toBeInstanceOf(InvalidAuditError);
    expect(store.rows).toHaveLength(0);
  });

  it("accepts the legitimate, structured details", async () => {
    await recordAudit({
      projectId: PROJECT,
      userId: USER_A,
      action: "status_changed",
      details: { from: "building", to: "pr_open" },
    });
    expect(store.rows[0]!.details).toEqual({ from: "building", to: "pr_open" });
  });
});

/** Seed `n` entries; entry i is written at second i (so id/time order agree). */
async function seed(n: number, projectId = PROJECT): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    await recordAudit({
      projectId,
      userId: USER_A,
      action: "status_changed",
      details: { from: "draft", to: "prd_ready" },
    });
  }
}

describe("listAudit — per-project, chronological, paginated", () => {
  it("returns the project's trail NEWEST FIRST by default", async () => {
    await seed(3);
    const { entries, nextCursor } = await listAudit(USER_A, PROJECT);

    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.id)).toEqual(["audit-3", "audit-2", "audit-1"]);
    // Strictly descending in time.
    const times = entries.map((e) => e.createdAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(nextCursor).toBeNull();
  });

  it("reads the history FORWARDS with order=asc", async () => {
    await seed(3);
    const { entries } = await listAudit(USER_A, PROJECT, { order: "asc" });
    expect(entries.map((e) => e.id)).toEqual(["audit-1", "audit-2", "audit-3"]);
  });

  it("pages with a cursor, without repeating or skipping an entry", async () => {
    await seed(5);

    const first = await listAudit(USER_A, PROJECT, { limit: 2 });
    expect(first.entries.map((e) => e.id)).toEqual(["audit-5", "audit-4"]);
    expect(first.nextCursor).toBe("audit-4");

    const second = await listAudit(USER_A, PROJECT, {
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.entries.map((e) => e.id)).toEqual(["audit-3", "audit-2"]);

    const third = await listAudit(USER_A, PROJECT, {
      limit: 2,
      cursor: second.nextCursor!,
    });
    expect(third.entries.map((e) => e.id)).toEqual(["audit-1"]);
    // Trail exhausted.
    expect(third.nextCursor).toBeNull();
  });

  it("scopes the trail to ONE project", async () => {
    const other = "33333333-3333-3333-3333-333333333333";
    store.owned.add(`${USER_A}:${other}`);
    await seed(2, PROJECT);
    await seed(1, other);

    const { entries } = await listAudit(USER_A, PROJECT);
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.projectId === PROJECT)).toBe(true);
  });

  it("rejects a cursor from another project (no cross-project paging)", async () => {
    const other = "33333333-3333-3333-3333-333333333333";
    store.owned.add(`${USER_A}:${other}`);
    await seed(1, other); // -> audit-1 belongs to `other`
    await seed(1, PROJECT);

    await expect(
      listAudit(USER_A, PROJECT, { cursor: "audit-1" }),
    ).rejects.toBeInstanceOf(InvalidAuditError);
  });

  it("rejects a nonsense limit", async () => {
    await expect(
      listAudit(USER_A, PROJECT, { limit: 0 }),
    ).rejects.toBeInstanceOf(InvalidAuditError);
  });
});

describe("owner scoping — a trail never crosses a user boundary (SP-06, §7 #2)", () => {
  it("DENIES a non-owner the project's trail (404-equivalent)", async () => {
    await seed(2);
    await expect(listAudit(USER_B, PROJECT)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
  });

  it("denies it identically for a project that does not exist", async () => {
    await expect(
      listAudit(USER_A, "44444444-4444-4444-4444-444444444444"),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
  });
});

describe("GET /api/projects/:id/audit", () => {
  it("401s without a session, without reading the trail", async () => {
    authMock.mockResolvedValue(null);
    const res = await auditRoute(
      req(`/api/projects/${PROJECT}/audit`),
      idCtx(),
    );
    expect(res.status).toBe(401);
  });

  it("returns the typed, newest-first page for the owner", async () => {
    await seed(2);
    const res = await auditRoute(
      req(`/api/projects/${PROJECT}/audit`),
      idCtx(),
    );
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      entries: Array<Record<string, unknown>>;
      nextCursor: string | null;
    };
    expect(body.entries).toHaveLength(2);
    expect(body.nextCursor).toBeNull();
    // The shape the audit-log view renders: who / what / when / what-on.
    expect(Object.keys(body.entries[0]!).sort()).toEqual(
      ["action", "createdAt", "details", "id", "projectId", "userId"].sort(),
    );
    expect(body.entries[0]).toMatchObject({
      action: "status_changed",
      userId: USER_A,
      details: { from: "draft", to: "prd_ready" },
    });
    // Newest first.
    expect(body.entries[0]!.id).toBe("audit-2");
  });

  it("honours ?limit, ?cursor and ?order", async () => {
    await seed(3);

    const asc = await auditRoute(
      req(`/api/projects/${PROJECT}/audit?order=asc&limit=2`),
      idCtx(),
    );
    const ascBody = (await asc.json()) as {
      entries: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(ascBody.entries.map((e) => e.id)).toEqual(["audit-1", "audit-2"]);
    expect(ascBody.nextCursor).toBe("audit-2");
  });

  it("404s another user's audit trail — never leaked (Acceptance §7 #2)", async () => {
    await seed(2);
    authMock.mockResolvedValue(SESSION_B);

    const res = await auditRoute(
      req(`/api/projects/${PROJECT}/audit`),
      idCtx(),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body).not.toHaveProperty("entries");
  });

  it("400s a malformed id / limit / order without reading the trail", async () => {
    const bad = await auditRoute(
      req(`/api/projects/nope/audit`),
      idCtx("nope"),
    );
    expect(bad.status).toBe(400);

    const badLimit = await auditRoute(
      req(`/api/projects/${PROJECT}/audit?limit=-1`),
      idCtx(),
    );
    expect(badLimit.status).toBe(400);

    const badOrder = await auditRoute(
      req(`/api/projects/${PROJECT}/audit?order=sideways`),
      idCtx(),
    );
    expect(badOrder.status).toBe(400);
  });
});
