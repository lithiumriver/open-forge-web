import { NextResponse, type NextRequest } from "next/server";

import { BadRequestError, handleApiError } from "@/lib/api/errors";
import { setUserLimit } from "@/lib/limits";
import { requireAdmin } from "@/lib/session";

/**
 * Set or clear a user's usage limit (Access & Admin, ADMIN-FR-03).
 *
 *   PATCH|POST /api/admin/users/:id/limit
 *   body: { "limit": <non-negative integer> | null }   // null = clear (unlimited)
 *   200:  { "user": { id, email, name, isAdmin, monthlyTokenLimit } }
 *
 * Auth: `requireAdmin()` -> 401 (unauth) / 403 (non-admin). Invalid input -> 400;
 * unknown user id -> 404 (via the shared typed error handler).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validate the `limit` field: a non-negative safe integer, or `null` to clear. */
function parseLimit(value: unknown): number | null {
  if (value === null) {
    return null;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    !Number.isSafeInteger(value)
  ) {
    throw new BadRequestError(
      "`limit` must be a non-negative integer (tokens) or null to clear the limit.",
    );
  }
  return value;
}

async function handle(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    await requireAdmin();

    const { id } = await ctx.params;
    if (!UUID_RE.test(id)) {
      throw new BadRequestError("Invalid user id.");
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      throw new BadRequestError("Request body must be valid JSON.");
    }
    if (typeof body !== "object" || body === null || !("limit" in body)) {
      throw new BadRequestError(
        "Request body must include a `limit` field (non-negative integer or null).",
      );
    }

    const limit = parseLimit((body as { limit: unknown }).limit);
    const user = await setUserLimit(id, limit);
    return NextResponse.json({ user });
  } catch (err) {
    return handleApiError(err);
  }
}

export const PATCH = handle;
export const POST = handle;
