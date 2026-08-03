import "server-only";

/**
 * Usage metering (Access & Admin, ADMIN-FR-02) — server-only barrel.
 *
 * Write side: `recordUsage` / `meterAnthropicUsage` persist per-call Anthropic
 * token usage keyed by the acting user. Read side: aggregation helpers return
 * period-to-date totals per user and an admin-facing all-users rollup.
 */

export {
  recordUsage,
  meterAnthropicUsage,
  normalizeUsage,
  type RecordUsageInput,
  type MeterOptions,
  type ActingUser,
  type AnthropicUsageSource,
} from "./record";

export {
  getUsageForUser,
  getUsageTotals,
  getUsageForAllUsers,
  windowForPeriod,
} from "./aggregate";

export type {
  UsagePeriod,
  UsageWindow,
  UsageTotals,
  UserUsageRollup,
} from "./types";
