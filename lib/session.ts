import { auth } from "@/lib/auth";

/**
 * Typed server-side session/role guards for route handlers, server components,
 * and server actions (Access & Admin, ADMIN-FR-01).
 *
 * `requireUser`/`requireAdmin` throw typed errors so callers can translate them
 * to responses; `getSessionUser` returns the user or `null` for soft checks.
 */

export type SessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
  image?: string | null;
  isAdmin: boolean;
};

/** Thrown when no authenticated session is present (map to HTTP 401). */
export class UnauthorizedError extends Error {
  readonly status = 401 as const;
  constructor(message = "Authentication required") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

/** Thrown when the user is authenticated but lacks admin rights (HTTP 403). */
export class ForbiddenError extends Error {
  readonly status = 403 as const;
  constructor(message = "Admin privileges required") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/** Returns the current session user, or `null` when unauthenticated. */
export async function getSessionUser(): Promise<SessionUser | null> {
  const session = await auth();
  const user = session?.user;
  if (!user?.id) {
    return null;
  }
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    image: user.image,
    isAdmin: Boolean(user.isAdmin),
  };
}

/** Returns the current user or throws {@link UnauthorizedError}. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) {
    throw new UnauthorizedError();
  }
  return user;
}

/** Returns the current admin user or throws Unauthorized/Forbidden. */
export async function requireAdmin(): Promise<SessionUser> {
  const user = await requireUser();
  if (!user.isAdmin) {
    throw new ForbiddenError();
  }
  return user;
}
