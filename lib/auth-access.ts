/**
 * Pure, runtime-agnostic route-access policy for Forge Web (SP-03).
 *
 * Extracted so both `middleware.ts` and unit tests share one source of truth
 * without importing Auth.js or the edge runtime.
 */

/** The sign-in fallback route (must match `authConfig.pages.signIn`). */
export const SIGN_IN_PATH = "/signin";

/**
 * Paths reachable WITHOUT authentication:
 *   - `/api/auth/*`   — the Auth.js endpoints themselves (sign-in/callback).
 *   - `/signin`       — the sign-in page (redirect target).
 *   - `/api/health`   — container health checks must not require a session.
 *
 * Static assets are excluded upstream by the middleware `matcher`.
 */
export function isPublicPath(pathname: string): boolean {
  return (
    pathname === SIGN_IN_PATH ||
    pathname.startsWith("/api/auth") ||
    pathname === "/api/health"
  );
}

export type AccessDecision = "allow" | "unauthorized-api" | "redirect-signin";

/**
 * Decide what to do with a request given its path and whether the caller has a
 * valid session. Public paths are always allowed. Unauthenticated API calls get
 * a 401 (no HTML redirect); unauthenticated page requests are redirected to the
 * sign-in page.
 */
export function evaluateAccess(
  pathname: string,
  isAuthenticated: boolean,
): AccessDecision {
  if (isPublicPath(pathname)) {
    return "allow";
  }
  if (isAuthenticated) {
    return "allow";
  }
  return pathname.startsWith("/api/") ? "unauthorized-api" : "redirect-signin";
}

/**
 * Decide whether an SSO identity may sign in (SP-03). Provider-agnostic (works
 * on the resolved email); pure so the policy is unit-tested independently of the
 * Auth.js callback that calls it.
 *
 * - No email → denied.
 * - Allow-list set → the email's domain must be in it.
 * - Allow-list EMPTY → **fail-closed in production** (denied — an empty list
 *   would otherwise admit any account the tenant lets through); open in
 *   dev/test for convenience.
 */
export function evaluateSignIn(
  email: string | null | undefined,
  allowedDomains: readonly string[],
  opts: { production: boolean },
): boolean {
  const normalized = email?.toLowerCase();
  if (!normalized || !normalized.includes("@")) {
    return false;
  }
  if (allowedDomains.length === 0) {
    return !opts.production;
  }
  const domain = normalized.slice(normalized.lastIndexOf("@") + 1);
  return allowedDomains.includes(domain);
}
