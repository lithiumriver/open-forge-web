import "server-only";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";

/**
 * Prisma client singleton (server-only).
 *
 * Next.js hot-reloads modules in development, which would otherwise create a new
 * `PrismaClient` (and a new connection pool) on every reload. We cache a single
 * instance on `globalThis` outside production to avoid exhausting connections.
 *
 * Domain models are added by later features via migrations; this client is the
 * shared connection every server-side data-access layer builds on.
 */

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

// Prisma 7 connects through a driver adapter. The pg pool connects lazily, so
// constructing this at import time performs no I/O; `DATABASE_URL` is only
// required once a query actually runs.
const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL ?? "",
});

export const prisma: PrismaClient =
  globalForPrisma.prisma ?? new PrismaClient({ adapter });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
