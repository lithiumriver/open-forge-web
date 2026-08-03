import NextAuth from "next-auth";

import { prisma } from "@/lib/db";
import { serverEnv } from "@/lib/env";
import { authConfig } from "@/lib/auth.config";
import { evaluateSignIn } from "@/lib/auth-access";

/**
 * Node-runtime Auth.js v5 instance for Forge Web (Access & Admin, ADMIN-FR-01).
 *
 * This instance owns the DB-touching callbacks and therefore MUST only be
 * imported from Node contexts (route handlers, server components, server
 * actions) — never from `proxy.ts` (which uses the edge-safe `authConfig`
 * directly). See `lib/auth.config.ts` for the JWT-vs-adapter rationale.
 *
 * Callback chain (JWT strategy):
 *   signIn  — enforces the company email-domain allow-list (SP-03).
 *   jwt     — on sign-in, UPSERTS the SSO identity into `users` and stamps the
 *             user id + admin role onto the token (server-side session state).
 *   session — projects the user id + admin role from the token onto the
 *             typed `session.user` consumed by route guards / the dashboard.
 */

/**
 * Resolve a stable, lower-cased email for a signing-in identity. Microsoft
 * Entra ID work/school accounts sometimes omit the `email` claim and carry the
 * address only in `preferred_username` (the UPN); fall back to it so a valid
 * org user is never wrongly denied. Returns null if no email-shaped value.
 */
function resolveEmail(
  user: { email?: string | null } | undefined,
  profile: unknown,
): string | null {
  const p = (profile ?? {}) as Record<string, unknown>;
  const candidate =
    user?.email ??
    (typeof p.email === "string" ? p.email : undefined) ??
    (typeof p.preferred_username === "string"
      ? p.preferred_username
      : undefined);
  const normalized = candidate?.toLowerCase();
  return normalized && normalized.includes("@") ? normalized : null;
}
export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  callbacks: {
    async signIn({ user, profile }) {
      // Company-domain allow-list (SP-03), FAIL-CLOSED in production: an unset
      // list would otherwise admit any account the tenant lets through, so
      // production denies all sign-ins until AUTH_ALLOWED_EMAIL_DOMAINS is set.
      const email = resolveEmail(user, profile);
      const allowed = serverEnv.AUTH_ALLOWED_EMAIL_DOMAINS;
      const production = process.env.NODE_ENV === "production";
      const ok = evaluateSignIn(email, allowed, { production });
      if (!ok && production && allowed.length === 0 && email) {
        console.error(
          "[auth] AUTH_ALLOWED_EMAIL_DOMAINS is unset in production — refusing all " +
            "sign-ins (SP-03). Set it to your company domain(s) to allow access.",
        );
      }
      return ok;
    },

    async jwt({ token, user, profile }) {
      // `user`/`profile` are only present on initial sign-in. Upsert the SSO
      // identity into our own `users` table and load the persisted admin role.
      const email = user ? resolveEmail(user, profile) : null;
      if (email) {
        const record = await prisma.user.upsert({
          where: { email },
          update: {
            name: user?.name ?? undefined,
            image: user?.image ?? undefined,
          },
          create: {
            email,
            name: user?.name ?? undefined,
            image: user?.image ?? undefined,
            // Cost guardrail: bound the shared key by default (NULL = unlimited).
            monthlyTokenLimit: serverEnv.DEFAULT_MONTHLY_TOKEN_LIMIT,
          },
        });
        token.userId = record.id;
        token.isAdmin = record.isAdmin;
      }
      return token;
    },

    async session({ session, token }) {
      if (session.user) {
        session.user.id = (token.userId as string | undefined) ?? "";
        session.user.isAdmin = Boolean(token.isAdmin);
      }
      return session;
    },
  },
});
