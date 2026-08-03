import "server-only";

/**
 * Shared types for the usage-metering layer (Access & Admin, ADMIN-FR-02).
 *
 * These describe the *aggregated* shape returned by the reporting helpers. The
 * per-call token shape lives in `lib/anthropic/usage.ts` ({@link TokenUsage}) and
 * is reused directly by `recordUsage` — it is deliberately NOT redefined here.
 */

/** Named period-to-date windows for `getUsageTotals`. */
export type UsagePeriod = "day" | "week" | "month" | "all";

/** A half-open time window `[since, until)` used to scope aggregation queries. */
export interface UsageWindow {
  /** Inclusive lower bound; omit for "all time". */
  readonly since?: Date;
  /** Exclusive upper bound; omit for "up to now". */
  readonly until?: Date;
}

/**
 * Summed token counts over a set of usage rows. Mirrors {@link TokenUsage}'s
 * numeric fields (all coerced to non-null numbers for summing) plus the count of
 * contributing calls.
 */
export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly thinkingTokens: number;
  readonly totalInputTokens: number;
  readonly totalTokens: number;
  /** Number of metered calls in the window. */
  readonly requestCount: number;
}

/** Per-user rollup for the admin usage view (usage totals joined to the user). */
export interface UserUsageRollup {
  readonly userId: string;
  readonly email: string;
  readonly name: string | null;
  readonly totals: UsageTotals;
}
