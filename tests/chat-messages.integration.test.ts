import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * PRD Chat — Phase 1 (live DB): the `messages` migration applies cleanly ALONGSIDE
 * every prior migration, turns persist and reload in order, a non-owner can neither
 * read nor post to another user's thread (404), and a dropped stream's partial can
 * never corrupt the thread (feature §6 scenario #5).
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

const CONTAINER = "forge-messages-pgtest";
const HOST_PORT = 55451;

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
    "POSTGRES_PASSWORD=chattest",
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
  return `postgresql://postgres:chattest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)("PRD Chat Phase 1 — chat turns (live DB)", () => {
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
    // Applies users + usage + monthly_token_limit + projects + artifacts + audit +
    // messages, in order. A failure here IS the "the messages migration applies
    // cleanly alongside all prior migrations" assertion.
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

  async function seedProject(label: string) {
    const { prisma } = await import("@/lib/db");
    const { createProject } = await import("@/lib/projects/repository");
    const user = await prisma.user.create({
      data: { email: `${label}-${Date.now()}-${Math.random()}@acme.com` },
    });
    const project = await createProject({ userId: user.id, title: label });
    return { user, project };
  }

  it("creates the `messages` table with its ordering index and idempotency guard", async () => {
    const { prisma } = await import("@/lib/db");

    const cols = await prisma.$queryRaw<Array<{ column_name: string }>>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'messages'
    `;
    expect(cols.map((c) => c.column_name).sort()).toEqual(
      [
        "id",
        "project_id",
        "role",
        "content",
        "complete",
        "client_turn_id",
        "created_at",
      ].sort(),
    );

    const idx = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'messages'
    `;
    const names = idx.map((i) => i.indexname);
    // Chronological reads of one project's thread.
    expect(names).toContain("messages_project_id_created_at_idx");
    // A retried turn cannot be appended twice.
    expect(names).toContain("messages_project_id_client_turn_id_key");
  }, 30_000);

  it("persists turns and reloads the thread in order", async () => {
    const { completeAssistantTurn, listTurns, startUserTurn, toMessageParams } =
      await import("@/lib/chat/messages");
    const { user, project } = await seedProject("thread-order");

    await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "Build a PRD assistant",
    });
    await completeAssistantTurn(project.id, "What problem does it solve?");
    const second = await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "PRDs take days to write",
    });

    // The conversation handed to Claude on this turn: chronological, ending with
    // the new user turn.
    expect(toMessageParams(second.history)).toEqual([
      { role: "user", content: "Build a PRD assistant" },
      { role: "assistant", content: "What problem does it solve?" },
      { role: "user", content: "PRDs take days to write" },
    ]);

    // And it survives a reload.
    const reloaded = await listTurns(user.id, project.id);
    expect(reloaded.map((t) => [t.role, t.content])).toEqual([
      ["user", "Build a PRD assistant"],
      ["assistant", "What problem does it solve?"],
      ["user", "PRDs take days to write"],
    ]);
  }, 30_000);

  it("a non-owner can neither READ nor POST to another user's thread (404)", async () => {
    const { listTurns, startUserTurn } = await import("@/lib/chat/messages");
    const { ProjectNotFoundError } = await import("@/lib/projects/errors");
    const { user, project } = await seedProject("owner");
    const { user: intruder } = await seedProject("intruder");

    await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "my private idea",
    });

    await expect(listTurns(intruder.id, project.id)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(
      startUserTurn({
        userId: intruder.id,
        projectId: project.id,
        content: "hijack",
      }),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);

    // Nothing leaked, and nothing was written.
    const turns = await listTurns(user.id, project.id);
    expect(turns).toHaveLength(1);
  }, 30_000);

  it("a dropped stream's partial never reaches the model and is pruned by the next turn", async () => {
    const {
      listTurns,
      recordPartialAssistantTurn,
      startUserTurn,
      toMessageParams,
    } = await import("@/lib/chat/messages");
    const { user, project } = await seedProject("recovery");

    await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "an idea",
    });
    // The stream dropped after a few tokens.
    const partial = await recordPartialAssistantTurn(project.id, "Half an ans");
    expect(partial?.complete).toBe(false);

    // The UI can see it...
    expect(await listTurns(user.id, project.id)).toHaveLength(2);

    // ...but the next turn prunes it, and the model never sees it.
    const next = await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "retry",
    });
    expect(toMessageParams(next.history)).toEqual([
      { role: "user", content: "an idea" },
      { role: "user", content: "retry" },
    ]);
    const after = await listTurns(user.id, project.id);
    expect(after.every((t) => t.complete)).toBe(true);
    expect(after).toHaveLength(2);
  }, 30_000);

  it("a retried turn (same clientTurnId) does not duplicate the user turn", async () => {
    const { listTurns, startUserTurn } = await import("@/lib/chat/messages");
    const { user, project } = await seedProject("idempotent");
    const clientTurnId = "33333333-3333-4333-8333-333333333333";

    const first = await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "an idea",
      clientTurnId,
    });
    const retry = await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "an idea",
      clientTurnId,
    });

    expect(retry.userTurn.id).toBe(first.userTurn.id);
    expect(await listTurns(user.id, project.id)).toHaveLength(1);
  }, 30_000);

  it("deleting a project cascades its chat turns", async () => {
    const { prisma } = await import("@/lib/db");
    const { startUserTurn } = await import("@/lib/chat/messages");
    const { deleteProject } = await import("@/lib/projects/repository");
    const { user, project } = await seedProject("cascade");

    await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "an idea",
    });
    await deleteProject(user.id, project.id);

    expect(
      await prisma.message.count({ where: { projectId: project.id } }),
    ).toBe(0);
  }, 30_000);
});
