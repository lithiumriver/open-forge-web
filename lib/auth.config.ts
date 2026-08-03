import type { NextAuthConfig } from "next-auth";

import { serverEnv } from "@/lib/env";
import { buildProviders } from "@/lib/auth-providers";

/**
 * Edge-safe Auth.js v5 configuration shared between the Node route handler
 * (`lib/auth.ts`) and the edge middleware (`middleware.ts`).
 *
 * IMPORTANT: this module must stay edge-runtime compatible — it MUST NOT import
 * `lib/db` (the Postgres driver-adapter Prisma client is Node-only). All
 * database work (the SSO-identity upsert, role loading) lives in the `jwt`
 * callback in `lib/auth.ts`, which runs only in the Node route-handler instance.
 *
 * Session strategy is JWT: sessions are stateless, signed/encrypted with
 * `AUTH_SECRET`, and always verified server-side (via `auth()` and middleware).
 * We chose JWT over the Prisma database-session adapter because Prisma 7's new
 * `prisma-client` generator emits a driver-adapter client at a custom path
 * (`lib/generated/prisma`) that `@auth/prisma-adapter` does not target, and DB
 * sessions would require adding Account/Session/VerificationToken tables now —
 * outside the Phase-1 `users`-only boundary. JWT + a DB upsert still satisfies
 * "server-side sessions" and "map SSO identity to a users record".
 */
export const authConfig = {
  // Selectable SSO providers — each is enabled only when its env vars are set
  // (see `lib/auth-providers.ts`). Secrets are read via the server-only
  // `lib/env` accessor so they are validated in one place and never exposed to
  // the browser. Access control (which users may sign in) is the email-domain
  // allow-list in the `signIn` callback (`lib/auth.ts`), plus, for Microsoft,
  // an optional single-tenant `issuer`.
  providers: buildProviders(),
  secret: serverEnv.AUTH_SECRET,
  session: { strategy: "jwt" },
  pages: {
    // Minimal fallback sign-in route (app/signin). frontend-engineer owns the
    // real screen; this only needs to exist so redirects resolve.
    signIn: "/signin",
  },
  trustHost: true,
} satisfies NextAuthConfig;

export default authConfig;
