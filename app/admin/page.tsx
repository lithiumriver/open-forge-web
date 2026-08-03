import { notFound } from "next/navigation";

import { LimitControl } from "@/components/admin/LimitControl";
import {
  formatLimit,
  formatRemaining,
  formatTokens,
  limitStatusLabel,
} from "@/components/admin/limit-control-logic";
import { LIMIT_PERIOD, getUsageWithLimits } from "@/lib/limits";
import { ForbiddenError, UnauthorizedError, requireAdmin } from "@/lib/session";

/**
 * Admin dashboard (Access & Admin, ADMIN-US-02 / UI §4).
 *
 * Server Component: gated by `requireAdmin()` so non-admins never see it
 * (unauthenticated callers are already redirected to /signin by middleware; an
 * authenticated non-admin is mapped to a 404 here). Usage data is read directly
 * from the server-only `lib/limits` aggregation helper — no self-fetch — so the
 * period-to-date rollup, each user's limit, remaining tokens and over-limit
 * status all come from a single source of truth. Interactive limit changes are
 * delegated to the `LimitControl` client component, which posts to
 * `PATCH /api/admin/users/:id/limit`.
 */
export const dynamic = "force-dynamic";

export const metadata = {
  title: "Admin · Forge Web",
};

export default async function AdminPage() {
  try {
    await requireAdmin();
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
      notFound();
    }
    throw err;
  }

  const users = await getUsageWithLimits();
  const sorted = [...users].sort(
    (a, b) => b.totals.totalTokens - a.totals.totalTokens,
  );

  return (
    <section className="admin">
      <h1>Admin · Usage &amp; Limits</h1>
      <p className="admin-period">
        Token usage for the current period ({LIMIT_PERIOD}), per user.
      </p>

      {sorted.length === 0 ? (
        <div className="empty-state" role="status">
          <h2>No users yet</h2>
          <p>Usage will appear here once people sign in and use the app.</p>
        </div>
      ) : (
        <div className="table-scroll">
          <table className="admin-table">
            <caption className="sr-only">
              Per-user token usage and configured limits for the current period.
            </caption>
            <thead>
              <tr>
                <th scope="col">User</th>
                <th scope="col" className="num">
                  Input
                </th>
                <th scope="col" className="num">
                  Output
                </th>
                <th scope="col" className="num">
                  Total
                </th>
                <th scope="col" className="num">
                  Limit
                </th>
                <th scope="col" className="num">
                  Remaining
                </th>
                <th scope="col">Status</th>
                <th scope="col">Set limit</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((u) => {
                const statusLabel = limitStatusLabel(u.limit, u.overLimit);
                return (
                  <tr
                    key={u.userId}
                    className={u.overLimit ? "row-over-limit" : undefined}
                  >
                    <th scope="row" className="user-cell">
                      <span className="user-name">{u.name ?? u.email}</span>
                      <span className="user-email">{u.email}</span>
                    </th>
                    <td className="num">
                      {formatTokens(u.totals.inputTokens)}
                    </td>
                    <td className="num">
                      {formatTokens(u.totals.outputTokens)}
                    </td>
                    <td className="num">
                      {formatTokens(u.totals.totalTokens)}
                    </td>
                    <td className="num">{formatLimit(u.limit)}</td>
                    <td className="num">{formatRemaining(u.remaining)}</td>
                    <td>
                      <span
                        className={
                          u.overLimit
                            ? "badge badge-over"
                            : u.limit === null
                              ? "badge badge-none"
                              : "badge badge-ok"
                        }
                      >
                        {statusLabel}
                      </span>
                    </td>
                    <td>
                      <LimitControl
                        userId={u.userId}
                        email={u.email}
                        currentLimit={u.limit}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
