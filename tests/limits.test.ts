import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Access & Admin — Phase 3 unit tests (ADMIN-FR-03).
 *
 * Exercise the limit math ({@link getLimitStatus}) and the hard-block guard
 * ({@link assertWithinLimit}) against an in-memory Prisma stub — no network, no
 * DB. `user.findUnique` returns the configured cap and `usage.aggregate` returns
 * the total tokens used, so the under/at/over/unlimited branches are genuinely
 * driven through `lib/limits`.
 */

const state = vi.hoisted(() => ({
  limit: null as number | null,
  totalTokens: 0,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async () => ({ monthlyTokenLimit: state.limit })),
    },
    usage: {
      aggregate: vi.fn(async () => ({
        _count: { _all: 1 },
        _sum: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          thinkingTokens: 0,
          totalInputTokens: 0,
          totalTokens: state.totalTokens,
        },
      })),
    },
  },
}));

import {
  UsageLimitExceededError,
  assertWithinLimit,
  getLimitStatus,
  limitPeriodWindow,
} from "@/lib/limits";

beforeEach(() => {
  state.limit = null;
  state.totalTokens = 0;
  vi.clearAllMocks();
});

describe("limitPeriodWindow — calendar-month-to-date (UTC)", () => {
  it("starts at 00:00 UTC on the first of the current month and ends now", () => {
    const now = new Date("2026-07-12T15:30:00.000Z");
    const { since, until } = limitPeriodWindow(now);
    expect(since?.toISOString()).toBe("2026-07-01T00:00:00.000Z");
    expect(until).toBe(now);
  });
});

describe("getLimitStatus — math", () => {
  it("null limit is never over-limit and reports remaining: null", async () => {
    state.limit = null;
    state.totalTokens = 1_000_000;
    const status = await getLimitStatus("u1");
    expect(status).toEqual({
      limit: null,
      used: 1_000_000,
      remaining: null,
      overLimit: false,
    });
  });

  it("under the limit: remaining is positive, not over", async () => {
    state.limit = 1000;
    state.totalTokens = 600;
    const status = await getLimitStatus("u1");
    expect(status).toEqual({
      limit: 1000,
      used: 600,
      remaining: 400,
      overLimit: false,
    });
  });

  it("exactly at the limit is over (blocked), remaining clamps to 0", async () => {
    state.limit = 1000;
    state.totalTokens = 1000;
    const status = await getLimitStatus("u1");
    expect(status).toMatchObject({ remaining: 0, overLimit: true });
  });

  it("over the limit is over, remaining never goes negative", async () => {
    state.limit = 1000;
    state.totalTokens = 1500;
    const status = await getLimitStatus("u1");
    expect(status).toMatchObject({ used: 1500, remaining: 0, overLimit: true });
  });

  it("a missing user record is treated as unlimited", async () => {
    const { prisma } = await import("@/lib/db");
    (prisma.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      null,
    );
    state.totalTokens = 42;
    const status = await getLimitStatus("ghost");
    expect(status).toMatchObject({ limit: null, overLimit: false });
  });
});

describe("assertWithinLimit — hard-block guard", () => {
  it("passes through and returns the status when under the limit", async () => {
    state.limit = 1000;
    state.totalTokens = 100;
    await expect(assertWithinLimit("u1")).resolves.toMatchObject({
      overLimit: false,
      remaining: 900,
    });
  });

  it("throws UsageLimitExceededError at the limit with a clear message", async () => {
    state.limit = 1000;
    state.totalTokens = 1000;
    await expect(assertWithinLimit("u1")).rejects.toBeInstanceOf(
      UsageLimitExceededError,
    );
    await expect(assertWithinLimit("u1")).rejects.toThrow(
      "Usage limit reached (1000/1000 tokens this month). Contact an admin to raise your limit.",
    );
  });

  it("throws over the limit and carries limit/used/status on the error", async () => {
    state.limit = 500;
    state.totalTokens = 900;
    try {
      await assertWithinLimit("u1");
      throw new Error("expected assertWithinLimit to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(UsageLimitExceededError);
      const e = err as UsageLimitExceededError;
      expect(e.status).toBe(429);
      expect(e.code).toBe("USAGE_LIMIT_EXCEEDED");
      expect(e.limit).toBe(500);
      expect(e.used).toBe(900);
    }
  });

  it("never throws when the user has no limit", async () => {
    state.limit = null;
    state.totalTokens = 10_000_000;
    await expect(assertWithinLimit("u1")).resolves.toMatchObject({
      overLimit: false,
    });
  });
});
