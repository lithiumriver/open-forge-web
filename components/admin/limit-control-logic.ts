/**
 * Pure, framework-free helpers for the admin usage dashboard and its limit
 * control (Access & Admin, ADMIN-FR-03 / UI §4). Kept out of the client
 * component so they can be unit-tested under the existing Node/Vitest harness
 * without a DOM environment. The `LimitControl` client component imports these,
 * so they are the load-bearing logic behind what the UI posts and renders.
 */

/** Result of validating the free-text limit input. */
export type ParsedLimit =
  | { readonly ok: true; readonly limit: number | null }
  | { readonly ok: false; readonly error: string };

const INVALID_LIMIT_MESSAGE =
  "Enter a whole number of tokens (0 or more), or leave blank to clear the limit.";

/**
 * Parse the limit text field into the exact `{ limit }` value posted to
 * `PATCH /api/admin/users/:id/limit`. An empty/blank field means "clear the
 * limit" (`null`); otherwise the value must be a non-negative safe integer,
 * mirroring the server-side validation in the route handler.
 */
export function parseLimitInput(raw: string): ParsedLimit {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: true, limit: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: INVALID_LIMIT_MESSAGE };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    return { ok: false, error: INVALID_LIMIT_MESSAGE };
  }
  return { ok: true, limit: value };
}

/** Format a token count for display (thousands-separated). */
export function formatTokens(count: number): string {
  return count.toLocaleString("en-US");
}

/** Human label for a configured limit, or "No limit" when unlimited. */
export function formatLimit(limit: number | null): string {
  return limit === null ? "No limit" : `${formatTokens(limit)} tokens`;
}

/** Human label for remaining tokens, or an em dash when there is no limit. */
export function formatRemaining(remaining: number | null): string {
  return remaining === null ? "—" : `${formatTokens(remaining)} tokens`;
}

/**
 * TEXTUAL over-limit indicator (ACC-04 — state is never encoded by color
 * alone). Returns the visible words shown alongside the row.
 */
export function limitStatusLabel(
  limit: number | null,
  overLimit: boolean,
): string {
  if (limit === null) {
    return "No limit";
  }
  return overLimit ? "Over limit" : "Within limit";
}

/** Confirmation text announced after a successful limit change (aria-live). */
export function limitSavedMessage(newLimit: number | null): string {
  return newLimit === null
    ? "Limit cleared — this user is now unlimited."
    : `Limit set to ${formatTokens(newLimit)} tokens.`;
}
