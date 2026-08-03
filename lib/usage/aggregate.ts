import "server-only";

import { prisma } from "@/lib/db";

import type {
  UsagePeriod,
  UsageTotals,
  UsageWindow,
  UserUsageRollup,
} from "./types";

/**
 * Read-side aggregation for per-user token usage (Access & Admin, ADMIN-FR-02).
 *
 * All queries scope on the indexed `userId` / `createdAt` columns and push the
 * summation into Postgres (`SUM`/`COUNT` via Prisma `aggregate`/`groupBy`) so
 * we never load individual rows into the app to total them.
 */

const ZERO_TOTALS: UsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  thinkingTokens: 0,
  totalInputTokens: 0,
  totalTokens: 0,
  requestCount: 0,
};

/** Shape of a Prisma `_sum` result over the usage token columns. */
interface TokenSums {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  thinkingTokens: number | null;
  totalInputTokens: number | null;
  totalTokens: number | null;
}

function toTotals(
  sums: TokenSums | undefined | null,
  count: number,
): UsageTotals {
  return {
    inputTokens: sums?.inputTokens ?? 0,
    outputTokens: sums?.outputTokens ?? 0,
    cacheReadInputTokens: sums?.cacheReadInputTokens ?? 0,
    cacheCreationInputTokens: sums?.cacheCreationInputTokens ?? 0,
    thinkingTokens: sums?.thinkingTokens ?? 0,
    totalInputTokens: sums?.totalInputTokens ?? 0,
    totalTokens: sums?.totalTokens ?? 0,
    requestCount: count,
  };
}

/** Translate a named period into a half-open window ending "now". */
export function windowForPeriod(
  period: UsagePeriod,
  now: Date = new Date(),
): UsageWindow {
  if (period === "all") {
    return {};
  }
  const since = new Date(now);
  if (period === "day") {
    since.setUTCDate(since.getUTCDate() - 1);
  } else if (period === "week") {
    since.setUTCDate(since.getUTCDate() - 7);
  } else {
    since.setUTCMonth(since.getUTCMonth() - 1);
  }
  return { since, until: now };
}

function createdAtFilter(
  window: UsageWindow,
): { gte?: Date; lt?: Date } | undefined {
  const filter: { gte?: Date; lt?: Date } = {};
  if (window.since) {
    filter.gte = window.since;
  }
  if (window.until) {
    filter.lt = window.until;
  }
  return filter.gte || filter.lt ? filter : undefined;
}

/**
 * Summed token totals for a single user within an optional `[since, until)`
 * window. Omitting `window` totals all of the user's usage.
 */
export async function getUsageForUser(
  userId: string,
  window: UsageWindow = {},
): Promise<UsageTotals> {
  const createdAt = createdAtFilter(window);
  const result = await prisma.usage.aggregate({
    where: { userId, ...(createdAt ? { createdAt } : {}) },
    _count: { _all: true },
    _sum: {
      inputTokens: true,
      outputTokens: true,
      cacheReadInputTokens: true,
      cacheCreationInputTokens: true,
      thinkingTokens: true,
      totalInputTokens: true,
      totalTokens: true,
    },
  });
  return toTotals(result._sum, result._count._all);
}

/** Period-to-date totals for a user, keyed by a named {@link UsagePeriod}. */
export async function getUsageTotals(
  userId: string,
  period: UsagePeriod,
): Promise<UsageTotals> {
  return getUsageForUser(userId, windowForPeriod(period));
}

/**
 * Per-user usage rollups for the admin view, joined to the user record. Users
 * with no usage in the window are included with zero totals, so the admin sees
 * the full roster. Ordered by total tokens descending (biggest spenders first).
 */
export async function getUsageForAllUsers(
  window: UsageWindow = {},
): Promise<UserUsageRollup[]> {
  const createdAt = createdAtFilter(window);
  const [grouped, users] = await Promise.all([
    prisma.usage.groupBy({
      by: ["userId"],
      where: createdAt ? { createdAt } : undefined,
      _count: { _all: true },
      _sum: {
        inputTokens: true,
        outputTokens: true,
        cacheReadInputTokens: true,
        cacheCreationInputTokens: true,
        thinkingTokens: true,
        totalInputTokens: true,
        totalTokens: true,
      },
    }),
    prisma.user.findMany({ select: { id: true, email: true, name: true } }),
  ]);

  const totalsByUser = new Map<string, UsageTotals>();
  for (const group of grouped) {
    totalsByUser.set(group.userId, toTotals(group._sum, group._count._all));
  }

  return users
    .map((user) => ({
      userId: user.id,
      email: user.email,
      name: user.name,
      totals: totalsByUser.get(user.id) ?? ZERO_TOTALS,
    }))
    .sort((a, b) => b.totals.totalTokens - a.totals.totalTokens);
}
