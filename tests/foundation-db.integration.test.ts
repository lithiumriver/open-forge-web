import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Foundation Key scenario 1 / Acceptance #2 — the migration TOOLING applies
 * cleanly against a *fresh* Postgres, and `lib/db` can connect and query it.
 *
 * BOUNDARY: Foundation ships migration tooling + the base datasource only; the
 * domain tables are owned by the features that need them. So this proves the
 * pipeline runs end-to-end — not that any particular table exists. The schema
 * check below is therefore a LEDGER of what has shipped: `users`/`usage`
 * (Access & Admin), `projects`/`artifacts`/`audit` (Projects & State) and
 * `messages` (PRD Chat) — and nothing a migration did not declare.
 *
 * Gating (this test hits a real database, so it is opt-in):
 *   - RUN_DB_TESTS unset            -> the whole suite is skipped.
 *   - RUN_DB_TESTS=docker           -> spin up an ephemeral `postgres:17`
 *                                      container here and tear it down after
 *                                      (used for local runs; needs Docker).
 *   - RUN_DB_TESTS=1 (any truthy)   -> use the DATABASE_URL already in the env
 *                                      (CI provides a Postgres service container).
 */

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

const mode = process.env.RUN_DB_TESTS;
const enabled = Boolean(mode);
const useDocker = mode === "docker";

// A deterministic-but-collision-avoiding container name + host port for the
// local Docker path. 5432 is often taken locally, so bind a high port.
const CONTAINER = "forge-foundation-pgtest";
const HOST_PORT = 55433;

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
    "POSTGRES_PASSWORD=foundationtest",
    "-e",
    "POSTGRES_DB=forge_test",
    "-p",
    `${HOST_PORT}:5432`,
    "postgres:17",
  ]);
  // Wait for readiness (pg_isready) — up to ~30s.
  let ready = false;
  for (let i = 0; i < 30; i += 1) {
    try {
      execFileSync(
        "docker",
        ["exec", CONTAINER, "pg_isready", "-U", "postgres"],
        {
          stdio: "ignore",
        },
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
  return `postgresql://postgres:foundationtest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)(
  "Foundation §7 #2 — migrations apply cleanly (live DB)",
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
      // Make the URL visible to the child prisma process AND to lib/db (which
      // reads process.env.DATABASE_URL when its adapter is constructed on import).
      process.env.DATABASE_URL = databaseUrl;
    }, 60_000);

    afterAll(async () => {
      // Close lib/db's pool before tearing the container down.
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

    it("`prisma migrate deploy` applies cleanly (exit 0) against the fresh DB", () => {
      // Exits non-zero (throws) on any failure connecting or applying. With the
      // Foundation-empty migration set this is a clean no-op that still proves the
      // deploy pipeline connects to and talks to the fresh database.
      const out = sh("npx", ["prisma", "migrate", "deploy"], {
        DATABASE_URL: databaseUrl,
      });
      expect(out).toMatch(
        /No pending migrations to apply|following migration/i,
      );
    }, 60_000);

    it("`lib/db` connects and runs SELECT 1 through the pg adapter", async () => {
      const { prisma } = await import("@/lib/db");
      const rows = await prisma.$queryRaw<
        Array<{ one: number }>
      >`SELECT 1 AS one`;
      expect(rows[0].one).toBe(1);
    }, 30_000);

    it("holds exactly the tables of the features built so far, and no others", async () => {
      const { prisma } = await import("@/lib/db");
      const rows = await prisma.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'
    `;
      const names = rows.map((r) => r.tablename).sort();

      // Tables for a feature appear once that feature is built, and not before.
      // Today: Access & Admin owns `users`/`usage`; Projects & State owns
      // `projects`/`artifacts`/`audit`; PRD Chat owns `messages`. Nothing else has
      // shipped a table yet, so this list IS the migration boundary — add to it when
      // a feature adds a migration, and the test tells you if a migration added more
      // than it said.
      expect(names).toEqual(
        [
          "_prisma_migrations",
          "artifacts",
          "audit",
          "messages",
          "projects",
          "usage",
          "users",
        ].sort(),
      );
    }, 30_000);
  },
);
