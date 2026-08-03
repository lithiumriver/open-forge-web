import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Access & Admin — Phase 1 / Acceptance #1: the `users` migration applies
 * cleanly against a fresh Postgres and produces the expected table + columns.
 *
 * Gating mirrors the Foundation DB suite (opt-in, hits a real database):
 *   - RUN_DB_TESTS unset   -> skipped.
 *   - RUN_DB_TESTS=docker  -> ephemeral `postgres:17` container (needs Docker).
 *   - RUN_DB_TESTS=1       -> use the DATABASE_URL already in the env (CI).
 */

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

const mode = process.env.RUN_DB_TESTS;
const enabled = Boolean(mode);
const useDocker = mode === "docker";

const CONTAINER = "forge-auth-pgtest";
const HOST_PORT = 55434;

function sh(cmd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync(cmd, args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
}

function startDockerPostgres(): string {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // no prior container — fine.
  }
  sh("docker", [
    "run",
    "--rm",
    "-d",
    "--name",
    CONTAINER,
    "-e",
    "POSTGRES_PASSWORD=authtest",
    "-e",
    "POSTGRES_DB=forge_test",
    "-p",
    `${HOST_PORT}:5432`,
    "postgres:17",
  ]);
  let ready = false;
  for (let i = 0; i < 30; i += 1) {
    try {
      execFileSync(
        "docker",
        ["exec", CONTAINER, "pg_isready", "-U", "postgres"],
        { stdio: "ignore" },
      );
      ready = true;
      break;
    } catch {
      execFileSync("bash", ["-c", "sleep 1"]);
    }
  }
  if (!ready) {
    throw new Error("ephemeral Postgres did not become ready in time");
  }
  return `postgresql://postgres:authtest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)(
  "Access & Admin §7 #1 — users migration applies cleanly (live DB)",
  () => {
    let databaseUrl: string;

    beforeAll(() => {
      if (useDocker) {
        databaseUrl = startDockerPostgres();
      } else {
        const preset = process.env.DATABASE_URL;
        if (!preset) {
          throw new Error(
            "RUN_DB_TESTS is set but DATABASE_URL is not; provide a Postgres service (CI) or use RUN_DB_TESTS=docker.",
          );
        }
        databaseUrl = preset;
      }
      process.env.DATABASE_URL = databaseUrl;
    }, 60_000);

    afterAll(async () => {
      try {
        const { prisma } = await import("@/lib/db");
        await prisma.$disconnect();
      } catch {
        // never imported — nothing to close.
      }
      if (useDocker) {
        stopDockerPostgres();
      }
    }, 30_000);

    it("`prisma migrate deploy` applies the users migration (exit 0)", () => {
      const out = sh("npx", ["prisma", "migrate", "deploy"], {
        DATABASE_URL: databaseUrl,
      });
      expect(out).toMatch(/following migration|No pending migrations/i);
    }, 60_000);

    it("creates a `users` table with the expected columns", async () => {
      const { prisma } = await import("@/lib/db");
      const rows = await prisma.$queryRaw<Array<{ column_name: string }>>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users'
      `;
      const cols = rows.map((r) => r.column_name).sort();
      for (const expected of [
        "id",
        "email",
        "name",
        "image",
        "isAdmin",
        "created_at",
        "updated_at",
      ]) {
        expect(cols).toContain(expected);
      }
    }, 30_000);

    it("enforces the unique email constraint and defaults isAdmin=false", async () => {
      const { prisma } = await import("@/lib/db");
      const email = `dup-${Date.now()}@acme.com`;
      const created = await prisma.user.create({ data: { email } });
      expect(created.isAdmin).toBe(false);
      await expect(prisma.user.create({ data: { email } })).rejects.toThrow();
    }, 30_000);
  },
);
