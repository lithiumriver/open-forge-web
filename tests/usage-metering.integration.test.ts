import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Access & Admin — Phase 2 / §7 #2 (live DB): the `usage` migration applies
 * cleanly against a fresh Postgres *alongside* the `users` migration, and rows
 * written through `recordUsage` read back correctly through the aggregation
 * helpers with accurate per-user totals.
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

const CONTAINER = "forge-usage-pgtest";
const HOST_PORT = 55435;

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
    "POSTGRES_PASSWORD=usagetest",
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
  return `postgresql://postgres:usagetest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)(
  "Access & Admin §7 #2 — usage metering round-trips (live DB)",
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
      // Apply users + usage migrations to the fresh DB.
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

    it("creates a `usage` table with the mirrored token columns", async () => {
      const { prisma } = await import("@/lib/db");
      const rows = await prisma.$queryRaw<Array<{ column_name: string }>>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'usage'
      `;
      const cols = rows.map((r) => r.column_name).sort();
      for (const expected of [
        "id",
        "user_id",
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
        "thinking_tokens",
        "total_input_tokens",
        "total_tokens",
        "model",
        "kind",
        "request_id",
        "created_at",
      ]) {
        expect(cols).toContain(expected);
      }
    }, 30_000);

    it("records usage per user and aggregates accurate per-user totals", async () => {
      const { prisma } = await import("@/lib/db");
      const { recordUsage, getUsageForUser, getUsageForAllUsers } =
        await import("@/lib/usage");

      const stamp = Date.now();
      const userA = await prisma.user.create({
        data: { email: `usage-a-${stamp}@acme.com` },
      });
      const userB = await prisma.user.create({
        data: { email: `usage-b-${stamp}@acme.com` },
      });

      const mk = (input: number, output: number, thinking: number | null) => ({
        inputTokens: input,
        outputTokens: output,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        thinkingTokens: thinking,
        totalInputTokens: input,
        totalTokens: input + output,
      });

      await recordUsage({
        userId: userA.id,
        usage: mk(100, 20, 5),
        model: "m",
        kind: "chat",
      });
      await recordUsage({
        userId: userA.id,
        usage: mk(50, 10, null),
        model: "m",
      });
      await recordUsage({
        userId: userB.id,
        usage: mk(1000, 200, 7),
        model: "m",
      });

      const a = await getUsageForUser(userA.id);
      expect(a.inputTokens).toBe(150);
      expect(a.outputTokens).toBe(30);
      expect(a.totalTokens).toBe(180);
      expect(a.thinkingTokens).toBe(5);
      expect(a.requestCount).toBe(2);

      const b = await getUsageForUser(userB.id);
      expect(b.totalTokens).toBe(1200);
      expect(b.requestCount).toBe(1);

      // `since` in the future excludes everything; in the past includes all.
      const future = await getUsageForUser(userA.id, {
        since: new Date(Date.now() + 60_000),
      });
      expect(future.requestCount).toBe(0);

      const rollups = await getUsageForAllUsers();
      const ra = rollups.find((r) => r.userId === userA.id);
      const rb = rollups.find((r) => r.userId === userB.id);
      expect(ra?.totals.totalTokens).toBe(180);
      expect(rb?.totals.totalTokens).toBe(1200);
      expect(ra?.email).toBe(userA.email);
    }, 60_000);
  },
);
