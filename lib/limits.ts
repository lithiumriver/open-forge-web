import "server-only";

import { prisma } from "@/lib/db";
import { getUsageForAllUsers, getUsageForUser } from "@/lib/usage";
import type { UsageWindow, UserUsageRollup } from "@/lib/usage";

/**
 * Per-user usage-limit enforcement (Access & Admin, ADMIN-FR-03).
 *
 * Policy (feature Open Q#1 / Q#3):
 *   - Each user has an optional cap on the number of **total tokens** they may
 *     consume within the *limit period* (`User.monthlyTokenLimit`, NULL =
 *     unlimited).
 *   - Over-limit behaviour is a **HARD BLOCK** on new AI calls: a future
 *     `/api/chat` route calls {@link assertWithinLimit} BEFORE hitting Anthropic
 *     and, if the user is at/over their cap, the guard throws
 *     {@link UsageLimitExceededError} with a clear, user-facing message instead
 *     of the request proceeding.
 *
 * The period is defined once here ({@link LIMIT_PERIOD}) so it can change in a
 * single place without a schema change. Usage totalling reuses the existing
 * period-to-date aggregation in `lib/usage`.
 */

/**
 * The rolling period a user's `monthlyTokenLimit` is measured over.
 *
 * Semantics: **calendar-month-to-date, UTC** — usage is summed from 00:00:00 UTC
 * on the first day of the current calendar month up to "now", and the cap
 * applies to `totalTokens` over that window. Documented as a single constant so
 * the period can be changed here alone (Open Q#1).
 */
export const LIMIT_PERIOD = "calendar-month-to-date" as const;
export type LimitPeriod = typeof LIMIT_PERIOD;

/** The `[since, until)` window for the current limit period (see {@link LIMIT_PERIOD}). */
export function limitPeriodWindow(now: Date = new Date()): UsageWindow {
  const since = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0),
  );
  return { since, until: now };
}

/** A user's limit status for the current period. */
export interface LimitStatus {
  /** The configured cap in total tokens, or `null` when unlimited. */
  readonly limit: number | null;
  /** Total tokens consumed in the current period. */
  readonly used: number;
  /** Tokens left before the cap (never negative), or `null` when unlimited. */
  readonly remaining: number | null;
  /** True when a cap is set and `used >= limit` (blocked). */
  readonly overLimit: boolean;
}

/**
 * Compute a user's {@link LimitStatus} for the current period. A `null` limit is
 * never over-limit and reports `remaining: null`.
 */
export async function getLimitStatus(
  userId: string,
  now: Date = new Date(),
): Promise<LimitStatus> {
  const [user, totals] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { monthlyTokenLimit: true },
    }),
    getUsageForUser(userId, limitPeriodWindow(now)),
  ]);

  const limit = user?.monthlyTokenLimit ?? null;
  const used = totals.totalTokens;

  if (limit === null) {
    return { limit: null, used, remaining: null, overLimit: false };
  }
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    overLimit: used >= limit,
  };
}

/**
 * Thrown by {@link assertWithinLimit} when a user is at/over their usage cap.
 * Catchable/typed so route handlers (and QA) can assert on it and translate it
 * to a response. Maps to HTTP 429 (see `lib/api/errors.ts`).
 */
export class UsageLimitExceededError extends Error {
  readonly status = 429 as const;
  readonly code = "USAGE_LIMIT_EXCEEDED" as const;
  readonly limit: number;
  readonly used: number;

  constructor(limit: number, used: number) {
    super(
      `Usage limit reached (${used}/${limit} tokens this month). ` +
        `Contact an admin to raise your limit.`,
    );
    this.name = "UsageLimitExceededError";
    this.limit = limit;
    this.used = used;
  }
}

/**
 * Hard-block guard: throws {@link UsageLimitExceededError} when the user is
 * at/over their cap, otherwise resolves with the current {@link LimitStatus}.
 *
 * A future chat route hard-blocks with a single line BEFORE the Anthropic call:
 *
 * ```ts
 * const user = await requireUser();
 * await assertWithinLimit(user.id); // throws UsageLimitExceededError -> 429 if over
 * const res = await createMessage(req);
 * await meterAnthropicUsage(user, res, { model: req.model, kind: "chat" });
 * ```
 */
export async function assertWithinLimit(
  userId: string,
  now: Date = new Date(),
): Promise<LimitStatus> {
  const status = await getLimitStatus(userId, now);
  if (status.overLimit && status.limit !== null) {
    throw new UsageLimitExceededError(status.limit, status.used);
  }
  return status;
}

/** A per-user usage rollup augmented with the user's limit + over-limit status. */
export interface UserUsageWithLimit extends UserUsageRollup {
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly overLimit: boolean;
}

/**
 * Admin overview: per-user usage rollup for the current limit period joined with
 * each user's configured limit and over-limit status. Reuses
 * {@link getUsageForAllUsers} for the totals so the aggregation logic lives in
 * one place; zero-usage users are still included (from the rollup).
 */
export async function getUsageWithLimits(
  now: Date = new Date(),
): Promise<UserUsageWithLimit[]> {
  const [rollups, users] = await Promise.all([
    getUsageForAllUsers(limitPeriodWindow(now)),
    prisma.user.findMany({ select: { id: true, monthlyTokenLimit: true } }),
  ]);

  const limitById = new Map(users.map((u) => [u.id, u.monthlyTokenLimit]));

  return rollups.map((rollup) => {
    const limit = limitById.get(rollup.userId) ?? null;
    const used = rollup.totals.totalTokens;
    return {
      ...rollup,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - used),
      overLimit: limit !== null && used >= limit,
    };
  });
}

/** The user record returned after setting/clearing a limit. */
export interface UserLimitRecord {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly isAdmin: boolean;
  readonly monthlyTokenLimit: number | null;
}

/**
 * Set (non-negative integer) or clear (`null`) a user's usage limit. Throws
 * Prisma's `P2025` when the user does not exist (mapped to 404 by the admin
 * route). Input validation lives in the route handler.
 */
export async function setUserLimit(
  userId: string,
  limit: number | null,
): Promise<UserLimitRecord> {
  return prisma.user.update({
    where: { id: userId },
    data: { monthlyTokenLimit: limit },
    select: {
      id: true,
      email: true,
      name: true,
      isAdmin: true,
      monthlyTokenLimit: true,
    },
  });
}
