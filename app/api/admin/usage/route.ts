import { NextResponse } from "next/server";

import { handleApiError } from "@/lib/api/errors";
import {
  LIMIT_PERIOD,
  getUsageWithLimits,
  limitPeriodWindow,
} from "@/lib/limits";
import { requireAdmin } from "@/lib/session";

/**
 * GET /api/admin/usage — admin-only per-user usage rollup for the current limit
 * period, joined with each user's configured limit and over-limit status
 * (Access & Admin, ADMIN-FR-03 / Acceptance §7 #3). Consumed by the admin
 * dashboard (built by frontend-engineer).
 *
 * Auth: `requireAdmin()` -> 401 (unauth) / 403 (non-admin).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    await requireAdmin();
    const now = new Date();
    const window = limitPeriodWindow(now);
    const users = await getUsageWithLimits(now);
    return NextResponse.json({
      period: LIMIT_PERIOD,
      since: window.since?.toISOString() ?? null,
      until: window.until?.toISOString() ?? null,
      users,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
