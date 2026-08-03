import "server-only";

/**
 * Usage metering (Access & Admin, ADMIN-FR-02) — server-only barrel.
 *
 * Write side: `recordUsage` / `meterLlmUsage` persist per-call LLM token
 * usage keyed by the acting user. Read side: aggregation helpers return
 * period-to-date totals per user and an admin-facing all-users rollup.
 */

export {
  recordUsage,
  meterLlmUsage,
  meterAnthropicUsage, // deprecated alias
  normalizeUsage,
  type RecordUsageInput,
  type MeterOptions,
  type ActingUser,
  type LlmUsageSource,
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
