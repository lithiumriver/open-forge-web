import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Access & Admin — Phase 3 / Acceptance §7 #3 (live DB): the new
 * `monthly_token_limit` migration applies cleanly *alongside* the prior
 * users/usage migrations, and limit enforcement reflects real aggregated usage
 * — a seeded user under their cap passes, and over their cap is hard-blocked.
 *
 * Gating mirrors the other DB suites (opt-in, hits a real database):
 *   - RUN_DB_TESTS unset   -> skipped.
 *   - RUN_DB_TESTS=docker  -> ephemeral `postgres:17` container (needs Docker).
 *   - RUN_DB_TESTS=1       -> use the DATABASE_URL already in the env (CI).
 */

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

const mode = process.env.RUN_DB_TESTS;
const enabled = Boolean(mode);
const useDocker = mode === "docker";

const CONTAINER = "forge-limit-pgtest";
const HOST_PORT = 55437;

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
    "POSTGRES_PASSWORD=limittest",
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
  return `postgresql://postgres:limittest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)(
  "Access & Admin §7 #3 — per-user limit enforcement (live DB)",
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
      // Apply users + usage + monthly_token_limit migrations to the fresh DB.
      sh("npx", ["prisma", "migrate", "deploy"], { DATABASE_URL: databaseUrl });
    }, 90_000);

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

    it("adds the nullable `monthly_token_limit` column (migration applies cleanly)", async () => {
      const { prisma } = await import("@/lib/db");
      const rows = await prisma.$queryRaw<
        Array<{ column_name: string; is_nullable: string; data_type: string }>
      >`
        SELECT column_name, is_nullable, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users'
          AND column_name = 'monthly_token_limit'
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0].is_nullable).toBe("YES");
      expect(rows[0].data_type).toBe("integer");
    }, 30_000);

    it("getLimitStatus / assertWithinLimit reflect real aggregated usage", async () => {
      const { prisma } = await import("@/lib/db");
      const { recordUsage } = await import("@/lib/usage");
      const { getLimitStatus, assertWithinLimit, UsageLimitExceededError } =
        await import("@/lib/limits");

      const stamp = Date.now();
      const user = await prisma.user.create({
        data: {
          email: `limit-${stamp}@acme.com`,
          monthlyTokenLimit: 1000,
        },
      });

      const mk = (total: number) => ({
        inputTokens: total,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        thinkingTokens: null,
        totalInputTokens: total,
        totalTokens: total,
      });

      // Under the cap: 400/1000.
      await recordUsage({ userId: user.id, usage: mk(400), model: "m" });
      let status = await getLimitStatus(user.id);
      expect(status).toMatchObject({
        limit: 1000,
        used: 400,
        remaining: 600,
        overLimit: false,
      });
      await expect(assertWithinLimit(user.id)).resolves.toMatchObject({
        overLimit: false,
      });

      // Push over the cap: 400 + 700 = 1100/1000.
      await recordUsage({ userId: user.id, usage: mk(700), model: "m" });
      status = await getLimitStatus(user.id);
      expect(status).toMatchObject({
        limit: 1000,
        used: 1100,
        remaining: 0,
        overLimit: true,
      });
      await expect(assertWithinLimit(user.id)).rejects.toBeInstanceOf(
        UsageLimitExceededError,
      );

      // Clearing the limit unblocks the user.
      await prisma.user.update({
        where: { id: user.id },
        data: { monthlyTokenLimit: null },
      });
      status = await getLimitStatus(user.id);
      expect(status).toMatchObject({ limit: null, overLimit: false });
      await expect(assertWithinLimit(user.id)).resolves.toMatchObject({
        overLimit: false,
      });
    }, 60_000);
  },
);
