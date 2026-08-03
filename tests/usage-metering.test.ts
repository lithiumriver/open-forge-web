import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TokenUsage } from "@/lib/anthropic/usage";

/**
 * Access & Admin — Phase 2 unit tests (ADMIN-FR-02).
 *
 * These exercise the metering write path and aggregation read path against an
 * in-memory Prisma stub (no network, no DB). The stub honours the `where`
 * clauses the real code builds — so per-user scoping and the `createdAt` window
 * boundary are genuinely driven through `lib/usage`, while the live-DB
 * integration suite validates the same behaviour against real Postgres.
 */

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

const SUM_COLUMNS = [
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "thinkingTokens",
  "totalInputTokens",
  "totalTokens",
] as const;

const state = vi.hoisted(() => {
  const rows: Row[] = [];
  const users: Array<{ id: string; email: string; name: string | null }> = [];
  return { rows, users };
});

function filter(where: {
  userId?: string;
  createdAt?: { gte?: Date; lt?: Date };
}): Row[] {
  return state.rows.filter((r) => {
    if (where?.userId && r.userId !== where.userId) return false;
    if (where?.createdAt?.gte && r.createdAt < where.createdAt.gte)
      return false;
    if (where?.createdAt?.lt && r.createdAt >= where.createdAt.lt) return false;
    return true;
  });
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
            id: `row-${state.rows.length + 1}`,
            createdAt: new Date(),
            ...data,
          };
          state.rows.push(row);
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
          const rows = filter(where);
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
          const rows = filter(where);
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
      findMany: vi.fn(async () => state.users),
    },
  },
}));

import {
  getUsageForAllUsers,
  getUsageForUser,
  getUsageTotals,
  meterAnthropicUsage,
  normalizeUsage,
  recordUsage,
  windowForPeriod,
} from "@/lib/usage";

function usage(overrides: Partial<TokenUsage> = {}): TokenUsage {
  return {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadInputTokens: 40,
    cacheCreationInputTokens: 10,
    thinkingTokens: 5,
    totalInputTokens: 150,
    totalTokens: 170,
    ...overrides,
  };
}

beforeEach(() => {
  state.rows.length = 0;
  state.users.length = 0;
  vi.clearAllMocks();
});

describe("recordUsage — field mapping", () => {
  it("maps every TokenUsage field into the row (no dropped fields)", async () => {
    const u = usage();
    const row = await recordUsage({
      userId: "user-a",
      usage: u,
      model: "claude-opus-4-8",
      kind: "chat",
      requestId: "req_123",
    });

    expect(row).toMatchObject({
      userId: "user-a",
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadInputTokens: u.cacheReadInputTokens,
      cacheCreationInputTokens: u.cacheCreationInputTokens,
      thinkingTokens: u.thinkingTokens,
      totalInputTokens: u.totalInputTokens,
      totalTokens: u.totalTokens,
      model: "claude-opus-4-8",
      kind: "chat",
      requestId: "req_123",
    });
  });

  it("persists nullable thinkingTokens and defaults optional labels to null", async () => {
    const row = await recordUsage({
      userId: "user-a",
      usage: usage({ thinkingTokens: null }),
      model: "claude-sonnet",
    });
    expect(row.thinkingTokens).toBeNull();
    expect(row.kind).toBeNull();
    expect(row.requestId).toBeNull();
  });
});

describe("normalizeUsage / meterAnthropicUsage — the route seam", () => {
  const rawUsage = {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 10,
    output_tokens_details: { thinking_tokens: 5 },
  };

  it("passes a pre-extracted TokenUsage straight through", () => {
    const u = usage();
    expect(normalizeUsage(u)).toBe(u);
  });

  it("extracts from a raw SDK Usage object", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(normalizeUsage(rawUsage as any)).toMatchObject({
      inputTokens: 100,
      totalInputTokens: 150,
      totalTokens: 170,
    });
  });

  it("extracts from a full response ({ usage })", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(normalizeUsage({ usage: rawUsage } as any)).toMatchObject({
      totalTokens: 170,
    });
  });

  it("preserves a wrapped { usage: TokenUsage } unchanged (does not zero it via extractUsage)", () => {
    // Regression guard for the hasUsageProp branch: a neutral TokenUsage
    // nested under `.usage` (camelCase fields) must NOT be handed to
    // `extractUsage`, which only understands the raw SDK's snake_case
    // `Usage` shape and would silently zero every field.
    const wrapped = { usage: usage({ totalTokens: 999, inputTokens: 321 }) };
    expect(normalizeUsage(wrapped)).toMatchObject({
      totalTokens: 999,
      inputTokens: 321,
    });
  });

  it("meterAnthropicUsage attributes a response's usage to the acting user", async () => {
    const user = { id: "user-a", isAdmin: false };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await meterAnthropicUsage(user, { usage: rawUsage } as any, {
      model: "claude-opus-4-8",
      kind: "chat",
    });
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({
      userId: "user-a",
      totalTokens: 170,
      model: "claude-opus-4-8",
      kind: "chat",
    });
  });

  it("meterLlmUsage records usage from a neutral LlmMessage", async () => {
    // Arrange a fake acting user + an LlmMessage-shaped source; reuse this file's
    // existing prisma mock / spy for `usage.create`.
    const message = {
      id: "msg_9",
      model: "test-model",
      stopReason: "stop",
      text: "hi",
      usage: {
        inputTokens: 5,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        thinkingTokens: null,
        totalInputTokens: 5,
        totalTokens: 8,
      },
    };
    const { meterLlmUsage } = await import("@/lib/usage");
    const rec = await meterLlmUsage({ id: "u1" }, message.usage, {
      model: message.model,
      kind: "chat",
      requestId: message.id,
    });
    expect(rec.totalTokens).toBe(8);
  });
});

describe("aggregation — sums, boundaries, and per-user scoping", () => {
  function push(partial: Partial<Row> & { userId: string; createdAt: Date }) {
    state.rows.push({
      id: `seed-${state.rows.length + 1}`,
      inputTokens: 10,
      outputTokens: 4,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      thinkingTokens: null,
      totalInputTokens: 10,
      totalTokens: 14,
      model: "m",
      kind: null,
      requestId: null,
      ...partial,
    });
  }

  it("sums correctly across multiple rows for a user", async () => {
    push({
      userId: "a",
      createdAt: new Date(),
      inputTokens: 100,
      outputTokens: 20,
      totalInputTokens: 150,
      totalTokens: 170,
      thinkingTokens: 5,
    });
    push({
      userId: "a",
      createdAt: new Date(),
      inputTokens: 5,
      outputTokens: 1,
      totalInputTokens: 5,
      totalTokens: 6,
      thinkingTokens: 2,
    });

    const totals = await getUsageForUser("a");
    expect(totals.inputTokens).toBe(105);
    expect(totals.outputTokens).toBe(21);
    expect(totals.totalInputTokens).toBe(155);
    expect(totals.totalTokens).toBe(176);
    expect(totals.thinkingTokens).toBe(7);
    expect(totals.requestCount).toBe(2);
  });

  it("returns zeroed totals when a user has no usage", async () => {
    const totals = await getUsageForUser("nobody");
    expect(totals).toMatchObject({
      totalTokens: 0,
      requestCount: 0,
      thinkingTokens: 0,
    });
  });

  it("respects the `since` window boundary", async () => {
    const now = new Date("2026-07-11T12:00:00Z");
    push({
      userId: "a",
      createdAt: new Date("2026-07-11T11:00:00Z"),
      totalTokens: 14,
    }); // inside last day
    push({
      userId: "a",
      createdAt: new Date("2026-07-01T00:00:00Z"),
      totalTokens: 99,
    }); // older than a day

    const dayWindow = windowForPeriod("day", now);
    const totals = await getUsageForUser("a", dayWindow);
    expect(totals.requestCount).toBe(1);
    expect(totals.totalTokens).toBe(14);

    const all = await getUsageForUser("a");
    expect(all.requestCount).toBe(2);
    expect(all.totalTokens).toBe(113);
  });

  it("never counts another user's rows (per-user scoping)", async () => {
    push({ userId: "a", createdAt: new Date(), totalTokens: 14 });
    push({ userId: "b", createdAt: new Date(), totalTokens: 500 });

    const a = await getUsageForUser("a");
    expect(a.totalTokens).toBe(14);
    const b = await getUsageForUser("b");
    expect(b.totalTokens).toBe(500);
  });

  it("getUsageTotals maps a named period to the matching window", async () => {
    const spy = state.rows;
    push({ userId: "a", createdAt: new Date(), totalTokens: 14 });
    const totals = await getUsageTotals("a", "all");
    expect(totals.totalTokens).toBe(14);
    expect(spy).toHaveLength(1);
  });

  it("getUsageForAllUsers rolls up per user, including zero-usage users, joined to the user record", async () => {
    state.users.push(
      { id: "a", email: "a@acme.com", name: "Ann" },
      { id: "b", email: "b@acme.com", name: null },
      { id: "c", email: "c@acme.com", name: "Cat" }, // no usage
    );
    push({ userId: "a", createdAt: new Date(), totalTokens: 100 });
    push({ userId: "a", createdAt: new Date(), totalTokens: 50 });
    push({ userId: "b", createdAt: new Date(), totalTokens: 200 });

    const rollups = await getUsageForAllUsers();
    expect(rollups.map((r) => r.userId)).toEqual(["b", "a", "c"]); // sorted desc by totalTokens
    const a = rollups.find((r) => r.userId === "a")!;
    expect(a).toMatchObject({ email: "a@acme.com", name: "Ann" });
    expect(a.totals.totalTokens).toBe(150);
    expect(a.totals.requestCount).toBe(2);
    const c = rollups.find((r) => r.userId === "c")!;
    expect(c.totals).toMatchObject({ totalTokens: 0, requestCount: 0 });
  });
});
