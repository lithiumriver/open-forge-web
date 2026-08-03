import type { DefaultSession } from "next-auth";

/**
 * Module augmentation for Forge Web's Access & Admin feature: adds the
 * application user id and admin role onto the Auth.js session and JWT so route
 * guards (`lib/session.ts`) are fully typed.
 */
declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      isAdmin: boolean;
    } & DefaultSession["user"];
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    userId?: string;
    isAdmin?: boolean;
  }
}
