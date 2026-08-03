import NextAuth from "next-auth";
import { NextResponse } from "next/server";

import { authConfig } from "@/lib/auth.config";
import { evaluateAccess, SIGN_IN_PATH } from "@/lib/auth-access";

/**
 * Global route protection (SP-03): every route and API endpoint requires an
 * authenticated session, except the public paths in `lib/auth-access.ts`
 * (Auth.js endpoints, the sign-in page, and `/api/health` for container health
 * checks). Unauthenticated API calls receive 401; unauthenticated page requests
 * are redirected to the sign-in page with a `callbackUrl`.
 *
 * This uses the edge-safe `authConfig` (no DB) so it can run on the edge
 * runtime; JWT sessions are verified here with `AUTH_SECRET`.
 */
const { auth } = NextAuth(authConfig);

export default auth((req) => {
  const { pathname, origin } = req.nextUrl;
  const decision = evaluateAccess(pathname, Boolean(req.auth));

  switch (decision) {
    case "allow":
      return NextResponse.next();
    case "unauthorized-api":
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    case "redirect-signin": {
      const url = new URL(SIGN_IN_PATH, origin);
      url.searchParams.set("callbackUrl", pathname);
      return NextResponse.redirect(url);
    }
  }
});

export const config = {
  // Run on everything except Next internals and static asset files. Public
  // routes (auth endpoints, /signin, /api/health) are handled in the callback.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.[^/]+$).*)"],
};
