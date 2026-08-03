import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Access & Admin — ACCEPTANCE SUITE, live-DB round-trips (feature §7 #2/#3).
 *
 * The always-on assertions live in `access-admin-acceptance.test.ts`; this
 * companion proves the SAME acceptance criteria against a REAL Postgres so the
 * Prisma queries, migrations, and aggregation SQL are exercised end-to-end:
 *
 *   #2  A simulated completed Anthropic response, run through the real
 *       `meterAnthropicUsage` seam, writes a `usage` row attributed to THAT
 *       user (matching token counts) and never to another user.
 *   #3  A seeded user over their aggregated period usage is hard-blocked by
 *       `assertWithinLimit`; the admin `setUserLimit` setter changes the cap
 *       and the new cap immediately takes effect.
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

const CONTAINER = "forge-accept-pgtest";
const HOST_PORT = 55439;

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
    "POSTGRES_PASSWORD=accepttest",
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
  return `postgresql://postgres:accepttest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)(
  "Access & Admin acceptance §7 #2/#3 — live DB",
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

    it("§7 #2 — a completed Anthropic response is metered to THAT user, not another", async () => {
      const { prisma } = await import("@/lib/db");
      const { meterAnthropicUsage, getUsageForUser } =
        await import("@/lib/usage");

      const stamp = Date.now();
      const acting = await prisma.user.create({
        data: { email: `acc-acting-${stamp}@acme.com` },
      });
      const other = await prisma.user.create({
        data: { email: `acc-other-${stamp}@acme.com` },
      });

      // A realistic completed Anthropic Messages response.
      const response = {
        id: `msg_${stamp}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-4-8",
        content: [{ type: "text", text: "done" }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 1200,
          output_tokens: 350,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 200,
          output_tokens_details: { thinking_tokens: 128 },
        },
      };

      const row = await meterAnthropicUsage(
        { id: acting.id },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        response as any,
        { model: "claude-opus-4-8", kind: "chat", requestId: response.id },
      );

      // The persisted row carries every reported token field, attributed to the
      // acting user (totalInput = 1200+800+200 = 2200 ; total = 2550).
      expect(row.userId).toBe(acting.id);
      expect(row).toMatchObject({
        inputTokens: 1200,
        outputTokens: 350,
        cacheReadInputTokens: 800,
        cacheCreationInputTokens: 200,
        thinkingTokens: 128,
        totalInputTokens: 2200,
        totalTokens: 2550,
        model: "claude-opus-4-8",
        kind: "chat",
        requestId: response.id,
      });

      // Reading back: only the acting user's usage; the other user has none.
      const actingTotals = await getUsageForUser(acting.id);
      expect(actingTotals.totalTokens).toBe(2550);
      expect(actingTotals.requestCount).toBe(1);

      const otherTotals = await getUsageForUser(other.id);
      expect(otherTotals.totalTokens).toBe(0);
      expect(otherTotals.requestCount).toBe(0);
    }, 60_000);

    it("§7 #3 — over-limit is hard-blocked; the admin setter changes the cap and it takes effect", async () => {
      const { prisma } = await import("@/lib/db");
      const { recordUsage } = await import("@/lib/usage");
      const {
        assertWithinLimit,
        getLimitStatus,
        setUserLimit,
        UsageLimitExceededError,
      } = await import("@/lib/limits");

      const stamp = Date.now();
      const user = await prisma.user.create({
        data: { email: `acc-limit-${stamp}@acme.com`, monthlyTokenLimit: 1000 },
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

      // Under the cap (400/1000) → passes.
      await recordUsage({ userId: user.id, usage: mk(400), model: "m" });
      await expect(assertWithinLimit(user.id)).resolves.toMatchObject({
        overLimit: false,
        remaining: 600,
      });

      // Push over the cap (1100/1000) → hard-blocked with a clear message.
      await recordUsage({ userId: user.id, usage: mk(700), model: "m" });
      const err = await assertWithinLimit(user.id).catch((e) => e);
      expect(err).toBeInstanceOf(UsageLimitExceededError);
      expect(err.status).toBe(429);
      expect(err.message).toContain("Usage limit reached (1100/1000 tokens");

      // The admin setter RAISES the cap to 2000 → the same user now passes.
      const updated = await setUserLimit(user.id, 2000);
      expect(updated.monthlyTokenLimit).toBe(2000);
      await expect(assertWithinLimit(user.id)).resolves.toMatchObject({
        overLimit: false,
      });

      // Clearing the cap (null) leaves the user unlimited.
      await setUserLimit(user.id, null);
      await expect(getLimitStatus(user.id)).resolves.toMatchObject({
        limit: null,
        overLimit: false,
      });
    }, 60_000);
  },
);
