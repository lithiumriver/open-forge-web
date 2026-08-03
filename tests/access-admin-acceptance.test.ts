import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Access & Admin — FORMAL ACCEPTANCE SUITE (feature §6 key scenarios / §7
 * acceptance criteria). Always-on (no live DB, no network): every external
 * dependency (Auth.js session, Anthropic SDK response, Prisma) is mocked, so
 * this runs in the default `npm test` and in CI on every push.
 *
 * The three feature §6 key scenarios are asserted EXPLICITLY as acceptance
 * checks, and exercise the REAL wiring (the actual `middleware.ts` export, the
 * real `lib/session` guards, the real `meterAnthropicUsage`/`recordUsage`
 * seam, the real `assertWithinLimit` guard, and the real admin route handlers):
 *
 *   1. Unauthenticated access is blocked (Acceptance #1, SP-03).
 *   2. A completed Anthropic call writes a correct per-user usage row (#2).
 *   3. An over-limit user is blocked with a clear message (#3), and an admin
 *      can view usage and set a limit that then takes effect.
 *
 * The live-DB round-trips for #2/#3 live in the gated companion file
 * `tests/access-admin-acceptance.integration.test.ts`.
 */

// --- Mock the edge auth wrapper used by `middleware.ts` ---------------------
// `NextAuth(authConfig)` returns `{ auth }`; our `auth(handler)` returns the
// handler unchanged so we can invoke the REAL middleware body directly with a
// synthetic request whose `.auth` we control (null = unauthenticated).
vi.mock("next-auth", () => ({
  default: () => ({ auth: (handler: unknown) => handler }),
}));
// Keep the edge config import cheap (avoid loading `lib/env`/Entra provider).
vi.mock("@/lib/auth.config", () => ({ authConfig: {} }));

// --- Mock the Node auth instance behind `lib/session` (server-side session) --
const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

// --- In-memory Prisma stub shared by the usage + limits + admin routes -------
// Honours the `where.userId` / `createdAt` clauses and the `select`ed sum
// columns the real code builds, and is STATEFUL so the "admin sets a limit and
// it takes effect" acceptance flow can be driven end-to-end.
interface Row {
  id: string;
  userId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  thinkingTokens: number | null;
  totalInputTokens: number;
  totalTokens: number;
  model: string;
  kind: string | null;
  requestId: string | null;
  createdAt: Date;
}
interface UserRec {
  id: string;
  email: string;
  name: string | null;
  isAdmin: boolean;
  monthlyTokenLimit: number | null;
}

const SUM_COLUMNS = [
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "thinkingTokens",
  "totalInputTokens",
  "totalTokens",
] as const;

const store = vi.hoisted(() => ({
  rows: [] as Row[],
  users: [] as UserRec[],
}));

function match(
  row: Row,
  where: { userId?: string; createdAt?: { gte?: Date; lt?: Date } } = {},
): boolean {
  if (where.userId && row.userId !== where.userId) return false;
  if (where.createdAt?.gte && row.createdAt < where.createdAt.gte) return false;
  if (where.createdAt?.lt && row.createdAt >= where.createdAt.lt) return false;
  return true;
}

function sumColumns(
  rows: Row[],
  select: Partial<Record<(typeof SUM_COLUMNS)[number], boolean>>,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const col of SUM_COLUMNS) {
    if (!select?.[col]) continue;
    const vals = rows
      .map((r) => r[col])
      .filter((v): v is number => v !== null && v !== undefined);
    out[col] = vals.length === 0 ? null : vals.reduce((a, b) => a + b, 0);
  }
  return out;
}

vi.mock("@/lib/db", () => ({
  prisma: {
    usage: {
      create: vi.fn(
        async ({ data }: { data: Omit<Row, "id" | "createdAt"> }) => {
          const row: Row = {
            id: `row-${store.rows.length + 1}`,
            createdAt: new Date(),
            ...data,
          };
          store.rows.push(row);
          return row;
        },
      ),
      aggregate: vi.fn(
        async ({
          where = {},
          _sum,
        }: {
          where?: { userId?: string; createdAt?: { gte?: Date; lt?: Date } };
          _sum: Partial<Record<string, boolean>>;
        }) => {
          const rows = store.rows.filter((r) => match(r, where));
          return {
            _count: { _all: rows.length },
            _sum: sumColumns(rows, _sum),
          };
        },
      ),
      groupBy: vi.fn(
        async ({
          where = {},
          _sum,
        }: {
          where?: { createdAt?: { gte?: Date; lt?: Date } };
          _sum: Partial<Record<string, boolean>>;
        }) => {
          const rows = store.rows.filter((r) => match(r, where));
          const byUser = new Map<string, Row[]>();
          for (const r of rows) {
            const list = byUser.get(r.userId) ?? [];
            list.push(r);
            byUser.set(r.userId, list);
          }
          return [...byUser.entries()].map(([userId, rs]) => ({
            userId,
            _count: { _all: rs.length },
            _sum: sumColumns(rs, _sum),
          }));
        },
      ),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        return store.users.find((u) => u.id === where.id) ?? null;
      }),
      findMany: vi.fn(async () => store.users),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { monthlyTokenLimit: number | null };
        }) => {
          const u = store.users.find((x) => x.id === where.id);
          if (!u) {
            throw Object.assign(new Error("Record not found"), {
              code: "P2025",
            });
          }
          u.monthlyTokenLimit = data.monthlyTokenLimit;
          return u;
        },
      ),
    },
  },
}));

// Imports AFTER the mocks so they bind to the stubs.
import proxy from "@/proxy";
import { SIGN_IN_PATH } from "@/lib/auth-access";
import {
  ForbiddenError,
  UnauthorizedError,
  getSessionUser,
  requireAdmin,
  requireUser,
} from "@/lib/session";
import { meterAnthropicUsage } from "@/lib/usage";
import { getUsageForUser } from "@/lib/usage";
import {
  UsageLimitExceededError,
  assertWithinLimit,
  limitPeriodWindow,
} from "@/lib/limits";
import { GET as getAdminUsage } from "@/app/api/admin/usage/route";
import { PATCH as patchLimit } from "@/app/api/admin/users/[id]/limit/route";
import { NextRequest } from "next/server";

const ORIGIN = "https://forge.example.com";

/** Build the synthetic request object the real middleware body reads. */
function edgeReq(pathname: string, authenticated: boolean) {
  return {
    nextUrl: { pathname, origin: ORIGIN },
    auth: authenticated ? { user: { id: "u1", isAdmin: false } } : null,
  };
}

// The real middleware default export is `auth(handler)`; with our mock that is
// just `handler`, so it takes a request and returns a NextResponse.
type MiddlewareFn = (
  req: ReturnType<typeof edgeReq>,
) => Promise<Response> | Response;
const runMiddleware = proxy as unknown as MiddlewareFn;

beforeEach(() => {
  store.rows.length = 0;
  store.users.length = 0;
  authMock.mockReset();
  vi.clearAllMocks();
});

/* ========================================================================== *
 * ACCEPTANCE #1 — Unauthenticated access is blocked (SP-03).                  *
 * Feature §6 key scenario 1 / §7 criterion 1.                                 *
 * ========================================================================== */
describe("Acceptance #1 — only authenticated users reach the app; sessions are server-side", () => {
  describe("the real middleware guards every route (protected vs. public)", () => {
    it("REDIRECTS an unauthenticated PAGE request to the sign-in page (with callbackUrl)", async () => {
      const res = await runMiddleware(edgeReq("/projects", false));
      expect(res.status).toBe(307);
      const location = res.headers.get("location") ?? "";
      expect(location).toContain(SIGN_IN_PATH);
      expect(location).toContain("callbackUrl");
      expect(location).toContain(encodeURIComponent("/projects"));
    });

    it("401s an unauthenticated API request (no HTML redirect)", async () => {
      const res = await runMiddleware(edgeReq("/api/projects", false));
      expect(res.status).toBe(401);
      expect(res.headers.get("location")).toBeNull();
      expect(await res.json()).toEqual({ error: "Unauthorized" });
    });

    it("does NOT block the public exceptions even when unauthenticated", async () => {
      for (const pathname of [
        "/api/auth/callback/google",
        "/api/auth/signin",
        SIGN_IN_PATH,
        "/api/health",
      ]) {
        const res = await runMiddleware(edgeReq(pathname, false));
        // NextResponse.next() → passthrough (200, no redirect).
        expect(res.status).toBe(200);
        expect(res.headers.get("location")).toBeNull();
        expect(res.headers.get("x-middleware-next")).toBe("1");
      }
    });

    it("ALLOWS a protected route once the request is authenticated", async () => {
      for (const pathname of ["/projects", "/api/projects"]) {
        const res = await runMiddleware(edgeReq(pathname, true));
        expect(res.status).toBe(200);
        expect(res.headers.get("location")).toBeNull();
      }
    });
  });

  describe("server-side session/role guards (lib/session)", () => {
    it("requireUser throws UnauthorizedError (401) when there is no session", async () => {
      authMock.mockResolvedValue(null);
      await expect(requireUser()).rejects.toBeInstanceOf(UnauthorizedError);
      // The session is resolved server-side via auth() (not from the client).
      expect(authMock).toHaveBeenCalled();
    });

    it("requireAdmin BLOCKS an authenticated non-admin with ForbiddenError (403)", async () => {
      authMock.mockResolvedValue({
        user: { id: "u1", email: "u1@acme.com", isAdmin: false },
      });
      await expect(requireAdmin()).rejects.toBeInstanceOf(ForbiddenError);
      const err = await requireAdmin().catch((e) => e);
      expect(err.status).toBe(403);
    });

    it("requireAdmin ALLOWS an authenticated admin", async () => {
      authMock.mockResolvedValue({
        user: { id: "admin1", email: "admin@acme.com", isAdmin: true },
      });
      await expect(requireAdmin()).resolves.toMatchObject({
        id: "admin1",
        isAdmin: true,
      });
    });

    it("getSessionUser projects the server-side session to a typed user", async () => {
      authMock.mockResolvedValue({
        user: { id: "u1", email: "u1@acme.com", isAdmin: false },
      });
      await expect(getSessionUser()).resolves.toMatchObject({
        id: "u1",
        isAdmin: false,
      });
    });
  });
});

/* ========================================================================== *
 * ACCEPTANCE #2 — A completed Anthropic call writes a correct per-user row.   *
 * Feature §6 key scenario 2 / §7 criterion 2.                                 *
 * ========================================================================== */
describe("Acceptance #2 — a completed Anthropic call attributes token usage to the acting user", () => {
  // A realistic completed Anthropic Messages response (SDK shape).
  const anthropicResponse = {
    id: "msg_01ACCEPTANCE",
    type: "message" as const,
    role: "assistant" as const,
    model: "claude-opus-4-8",
    content: [{ type: "text", text: "done" }],
    stop_reason: "end_turn" as const,
    usage: {
      input_tokens: 1200,
      output_tokens: 350,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 200,
      output_tokens_details: { thinking_tokens: 128 },
    },
  };
  // Expected 1:1 mapping (no field dropped/miscounted):
  //   totalInput = 1200 + 800 + 200 = 2200 ; total = 2200 + 350 = 2550
  const EXPECTED = {
    inputTokens: 1200,
    outputTokens: 350,
    cacheReadInputTokens: 800,
    cacheCreationInputTokens: 200,
    thinkingTokens: 128,
    totalInputTokens: 2200,
    totalTokens: 2550,
  };

  it("writes ONE usage row for the acting user with token counts matching the Anthropic-reported usage", async () => {
    const actingUser = { id: "user-acting", isAdmin: false };
    const row = await meterAnthropicUsage(
      actingUser,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      anthropicResponse as any,
      {
        model: "claude-opus-4-8",
        kind: "chat",
        requestId: anthropicResponse.id,
      },
    );

    expect(store.rows).toHaveLength(1);
    expect(row).toMatchObject({
      userId: "user-acting",
      ...EXPECTED,
      model: "claude-opus-4-8",
      kind: "chat",
      requestId: "msg_01ACCEPTANCE",
    });
  });

  it("attributes usage to THAT user and NOT to another user (per-user scoping)", async () => {
    const acting = { id: "user-acting", isAdmin: false };
    const other = { id: "user-other", isAdmin: false };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await meterAnthropicUsage(acting, anthropicResponse as any, {
      model: "claude-opus-4-8",
      kind: "chat",
    });
    // A completely different call for a different user.
    await meterAnthropicUsage(
      other,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { usage: { input_tokens: 5, output_tokens: 1 } } as any,
      { model: "claude-haiku", kind: "chat" },
    );

    // The acting user's aggregate reflects only their own tokens.
    const actingTotals = await getUsageForUser("user-acting");
    expect(actingTotals.totalTokens).toBe(EXPECTED.totalTokens);
    expect(actingTotals.requestCount).toBe(1);

    // The other user's row is separate and never leaks into the acting total.
    const otherTotals = await getUsageForUser("user-other");
    expect(otherTotals.totalTokens).toBe(6);
    expect(otherTotals.requestCount).toBe(1);

    expect(store.rows.map((r) => r.userId).sort()).toEqual([
      "user-acting",
      "user-other",
    ]);
  });
});

/* ========================================================================== *
 * ACCEPTANCE #3 — An over-limit user is blocked with a clear message; an      *
 * admin can view usage and set a limit that then takes effect.               *
 * Feature §6 key scenario 3 / §7 criterion 3.                                 *
 * ========================================================================== */
describe("Acceptance #3 — over-limit users are hard-blocked with a clear message", () => {
  /** Seed a user and a single usage row of `used` tokens in the current period. */
  function seedUser(rec: Partial<UserRec> & { id: string }, used: number) {
    store.users.push({
      email: `${rec.id}@acme.com`,
      name: null,
      isAdmin: false,
      monthlyTokenLimit: null,
      ...rec,
    });
    if (used > 0) {
      store.rows.push({
        id: `seed-${store.rows.length + 1}`,
        userId: rec.id,
        inputTokens: used,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        thinkingTokens: null,
        totalInputTokens: used,
        totalTokens: used,
        model: "m",
        kind: null,
        requestId: null,
        // Stamp at the start of the current limit period so the row is
        // deterministically inside the half-open `[since, now)` window (a
        // `new Date()` here can equal `until` in a same-millisecond unit run).
        createdAt: limitPeriodWindow().since ?? new Date(0),
      });
    }
  }

  it("throws UsageLimitExceededError (429) with a clear, user-facing message when at/over the cap", async () => {
    seedUser({ id: "over", monthlyTokenLimit: 1000 }, 1000); // exactly at the cap = blocked
    const err = await assertWithinLimit("over").catch((e) => e);
    expect(err).toBeInstanceOf(UsageLimitExceededError);
    expect(err.status).toBe(429);
    expect(err.message).toBe(
      "Usage limit reached (1000/1000 tokens this month). " +
        "Contact an admin to raise your limit.",
    );
  });

  it("lets a user UNDER their limit proceed", async () => {
    seedUser({ id: "under", monthlyTokenLimit: 1000 }, 600);
    await expect(assertWithinLimit("under")).resolves.toMatchObject({
      overLimit: false,
      remaining: 400,
    });
  });

  it("BONUS/§7#3: an admin sets a limit via the endpoint and it TAKES EFFECT (blocks the user)", async () => {
    const HEAVY_ID = "22222222-2222-2222-2222-222222222222";
    // Heavy user with no cap yet, already at 1,500 tokens this period.
    seedUser({ id: HEAVY_ID, monthlyTokenLimit: null }, 1500);
    // Uncapped → passes.
    await expect(assertWithinLimit(HEAVY_ID)).resolves.toMatchObject({
      overLimit: false,
    });

    // An admin posts a 1,000-token cap through the REAL admin route handler.
    authMock.mockResolvedValue({
      user: { id: "admin1", email: "admin@acme.com", isAdmin: true },
    });
    const setRes = await patchLimit(
      new NextRequest(`http://localhost/api/admin/users/${HEAVY_ID}/limit`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ limit: 1000 }),
      }),
      { params: Promise.resolve({ id: HEAVY_ID }) },
    );
    expect(setRes.status).toBe(200);
    expect((await setRes.json()).user.monthlyTokenLimit).toBe(1000);

    // The cap now takes effect: the same user is hard-blocked.
    const err = await assertWithinLimit(HEAVY_ID).catch((e) => e);
    expect(err).toBeInstanceOf(UsageLimitExceededError);
    expect(err.status).toBe(429);
    expect(err.message).toContain("Usage limit reached (1500/1000 tokens");
  });

  it("§7#3: an admin can VIEW per-user usage + over-limit status; the endpoint is auth-gated", async () => {
    seedUser({ id: "a", monthlyTokenLimit: 1000 }, 1500); // over
    seedUser({ id: "b", monthlyTokenLimit: null }, 300); // uncapped

    // Unauthenticated → 401.
    authMock.mockResolvedValue(null);
    expect((await getAdminUsage()).status).toBe(401);

    // Non-admin → 403.
    authMock.mockResolvedValue({
      user: { id: "b", email: "b@acme.com", isAdmin: false },
    });
    expect((await getAdminUsage()).status).toBe(403);

    // Admin → 200 with a rollup that flags the over-limit user.
    authMock.mockResolvedValue({
      user: { id: "admin1", email: "admin@acme.com", isAdmin: true },
    });
    const res = await getAdminUsage();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.period).toBe("calendar-month-to-date");
    const a = body.users.find((u: { userId: string }) => u.userId === "a");
    const b = body.users.find((u: { userId: string }) => u.userId === "b");
    expect(a).toMatchObject({ limit: 1000, overLimit: true });
    expect(a.totals.totalTokens).toBe(1500);
    expect(b).toMatchObject({ limit: null, overLimit: false });
  });
});
