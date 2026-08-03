import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Access & Admin — Phase 1 unit tests (ADMIN-FR-01 / Acceptance #1).
 *
 * Covers the route-access policy (public vs. protected, API 401 vs. page
 * redirect) and the typed session/role guards, with `auth()` mocked so no
 * live SSO / DB is touched.
 */

// Mock the Node auth instance so `lib/session` guards resolve to a controllable
// session. `vi.hoisted` keeps the mock fn available inside the hoisted factory.
const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

import {
  evaluateAccess,
  evaluateSignIn,
  isPublicPath,
} from "@/lib/auth-access";
import {
  ForbiddenError,
  UnauthorizedError,
  getSessionUser,
  requireAdmin,
  requireUser,
} from "@/lib/session";

describe("route-access policy (SP-03)", () => {
  it("treats auth endpoints, sign-in, and health as public", () => {
    expect(isPublicPath("/api/auth/callback/google")).toBe(true);
    expect(isPublicPath("/signin")).toBe(true);
    expect(isPublicPath("/api/health")).toBe(true);
  });

  it("treats app and other API routes as protected", () => {
    expect(isPublicPath("/")).toBe(false);
    expect(isPublicPath("/projects")).toBe(false);
    expect(isPublicPath("/api/projects")).toBe(false);
  });

  it("allows public paths regardless of auth", () => {
    expect(evaluateAccess("/api/health", false)).toBe("allow");
    expect(evaluateAccess("/signin", false)).toBe("allow");
  });

  it("allows protected paths only when authenticated", () => {
    expect(evaluateAccess("/", true)).toBe("allow");
    expect(evaluateAccess("/api/projects", true)).toBe("allow");
  });

  it("401s unauthenticated API calls and redirects unauthenticated pages", () => {
    expect(evaluateAccess("/api/projects", false)).toBe("unauthorized-api");
    expect(evaluateAccess("/dashboard", false)).toBe("redirect-signin");
  });
});

describe("session/role guards", () => {
  beforeEach(() => {
    authMock.mockReset();
  });

  it("getSessionUser returns null when unauthenticated", async () => {
    authMock.mockResolvedValue(null);
    await expect(getSessionUser()).resolves.toBeNull();
  });

  it("requireUser throws UnauthorizedError when unauthenticated", async () => {
    authMock.mockResolvedValue(null);
    await expect(requireUser()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("requireUser returns the typed user when authenticated", async () => {
    authMock.mockResolvedValue({
      user: { id: "u1", email: "a@acme.com", isAdmin: false },
    });
    const user = await requireUser();
    expect(user).toMatchObject({ id: "u1", isAdmin: false });
  });

  it("requireAdmin blocks a non-admin with ForbiddenError", async () => {
    authMock.mockResolvedValue({
      user: { id: "u1", email: "a@acme.com", isAdmin: false },
    });
    await expect(requireAdmin()).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("requireAdmin allows an admin", async () => {
    authMock.mockResolvedValue({
      user: { id: "u2", email: "admin@acme.com", isAdmin: true },
    });
    const admin = await requireAdmin();
    expect(admin.isAdmin).toBe(true);
  });
});

describe("evaluateSignIn — company allow-list, fail-closed in prod (SP-03)", () => {
  it("denies when there is no email", () => {
    expect(evaluateSignIn(undefined, ["acme.com"], { production: true })).toBe(
      false,
    );
    expect(evaluateSignIn(null, [], { production: false })).toBe(false);
    expect(evaluateSignIn("notanemail", [], { production: false })).toBe(false);
  });

  it("empty allow-list: allowed in dev/test, FAIL-CLOSED in production", () => {
    expect(evaluateSignIn("a@anything.com", [], { production: false })).toBe(
      true,
    );
    expect(evaluateSignIn("a@anything.com", [], { production: true })).toBe(
      false,
    );
  });

  it("with an allow-list, only listed domains pass (case-insensitive)", () => {
    const allowed = ["acme.com", "acme.io"];
    expect(evaluateSignIn("Sam@ACME.com", allowed, { production: true })).toBe(
      true,
    );
    expect(evaluateSignIn("x@acme.io", allowed, { production: false })).toBe(
      true,
    );
    expect(evaluateSignIn("x@evil.com", allowed, { production: true })).toBe(
      false,
    );
    expect(evaluateSignIn("x@evil.com", allowed, { production: false })).toBe(
      false,
    );
  });
});
