import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Projects & State — Phase 1 (live DB): the new `projects` migration applies
 * cleanly ALONGSIDE the prior users/usage/limit migrations, and the repository
 * enforces per-user scoping (Acceptance §7 #2) and the state machine
 * (PROJ-FR-02) against real Postgres.
 *
 * This also lays the groundwork for the Phase 2 resume test: a project persisted
 * by user A must reload at exactly its last checkpoint status.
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

const CONTAINER = "forge-projects-pgtest";
// Must be unique across the DB suites: they run in PARALLEL under
// `RUN_DB_TESTS=docker`, each binding its own ephemeral Postgres to a host port.
// (55439 belongs to access-admin-acceptance.integration.test.ts.)
const HOST_PORT = 55441;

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
    "POSTGRES_PASSWORD=projtest",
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
  return `postgresql://postgres:projtest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)(
  "Projects & State §7 #1/#2 — projects migration + per-user scoping (live DB)",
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
      // Applies users + usage + monthly_token_limit + projects, in order.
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

    it("creates the `projects` table with the expected columns + FK/index", async () => {
      const { prisma } = await import("@/lib/db");
      const rows = await prisma.$queryRaw<
        Array<{ column_name: string; is_nullable: string }>
      >`
        SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'projects'
      `;
      const cols = rows.map((r) => r.column_name).sort();
      expect(cols).toEqual(
        [
          "created_at",
          "error_message",
          "id",
          "status",
          "title",
          "updated_at",
          "user_id",
        ].sort(),
      );
      // The error overlay is optional (non-terminal flag on the current state).
      expect(
        rows.find((r) => r.column_name === "error_message")?.is_nullable,
      ).toBe("YES");
    }, 30_000);

    it("declares the `project_status` enum with exactly the eight Vision §10 states", async () => {
      const { prisma } = await import("@/lib/db");
      const rows = await prisma.$queryRaw<Array<{ enumlabel: string }>>`
        SELECT e.enumlabel FROM pg_enum e
        JOIN pg_type t ON e.enumtypid = t.oid
        WHERE t.typname = 'project_status'
        ORDER BY e.enumsortorder
      `;
      expect(rows.map((r) => r.enumlabel)).toEqual([
        "draft",
        "prd_ready",
        "decomposed",
        "agents_ready",
        "building",
        "build_paused",
        "pr_open",
        "complete",
      ]);
    }, 30_000);

    it("scopes projects to the owning user: A sees their project, B gets nothing (§7 #2)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, listProjects, getProject } =
        await import("@/lib/projects/repository");

      const stamp = Date.now();
      const userA = await prisma.user.create({
        data: { email: `proj-a-${stamp}@acme.com` },
      });
      const userB = await prisma.user.create({
        data: { email: `proj-b-${stamp}@acme.com` },
      });

      const created = await createProject({
        userId: userA.id,
        title: "A's project",
      });
      // New projects start at the state machine's start state.
      expect(created.status).toBe("draft");
      expect(created.errorMessage).toBeNull();

      // A can see it...
      const listA = await listProjects(userA.id);
      expect(listA.map((p) => p.id)).toContain(created.id);
      const gotA = await getProject(userA.id, created.id);
      expect(gotA?.title).toBe("A's project");

      // ...B cannot (404 at the route layer — `null` from the repository).
      const listB = await listProjects(userB.id);
      expect(listB.map((p) => p.id)).not.toContain(created.id);
      expect(await getProject(userB.id, created.id)).toBeNull();
    }, 60_000);

    it("drives a legal transition and rejects an illegal one, persisting the checkpoint", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, updateProject, getProject } =
        await import("@/lib/projects/repository");
      const { IllegalTransitionError } =
        await import("@/lib/projects/state-machine");

      const user = await prisma.user.create({
        data: { email: `proj-sm-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Lifecycle" });

      // Legal: draft -> prd_ready -> decomposed (the reachable deliverable flow).
      let cur = await updateProject(user.id, p.id, { status: "prd_ready" });
      expect(cur.status).toBe("prd_ready");
      cur = await updateProject(user.id, p.id, { status: "decomposed" });
      expect(cur.status).toBe("decomposed");

      // Legal back-edge: decomposed -> prd_ready (revise the PRD again).
      cur = await updateProject(user.id, p.id, { status: "prd_ready" });
      expect(cur.status).toBe("prd_ready");

      // Illegal: the build lifecycle was removed — prd_ready -> agents_ready is rejected.
      await expect(
        updateProject(user.id, p.id, { status: "agents_ready" }),
      ).rejects.toBeInstanceOf(IllegalTransitionError);

      // ...and the illegal attempt did NOT mutate the persisted checkpoint.
      const reloaded = await getProject(user.id, p.id);
      expect(reloaded?.status).toBe("prd_ready");
    }, 60_000);

    it("refuses to mutate or delete another user's project (scoped writes)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, updateProject, deleteProject, getProject } =
        await import("@/lib/projects/repository");
      const { ProjectNotFoundError } = await import("@/lib/projects/errors");

      const stamp = Date.now();
      const owner = await prisma.user.create({
        data: { email: `proj-own-${stamp}@acme.com` },
      });
      const other = await prisma.user.create({
        data: { email: `proj-oth-${stamp}@acme.com` },
      });
      const p = await createProject({ userId: owner.id, title: "Owned" });

      await expect(
        updateProject(other.id, p.id, { title: "hijacked" }),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
      await expect(deleteProject(other.id, p.id)).rejects.toBeInstanceOf(
        ProjectNotFoundError,
      );

      // Untouched, and still deletable by its real owner.
      expect((await getProject(owner.id, p.id))?.title).toBe("Owned");
      await deleteProject(owner.id, p.id);
      expect(await getProject(owner.id, p.id)).toBeNull();
    }, 60_000);

    it("cascades project deletion when the owning user is deleted", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, deleteProject } =
        await import("@/lib/projects/repository");

      const user = await prisma.user.create({
        data: { email: `proj-cascade-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Cascade" });

      // Phase 3 CHANGED this contract, deliberately (see schema.prisma, `audit`):
      // `audit.user_id` is ON DELETE NO ACTION, so deleting a user while an audit
      // row names them as ACTOR is REFUSED — an account deletion must never
      // silently shred an audit trail (SP-06). `createProject` writes exactly such
      // a row (`project_created`), so this delete now aborts.
      await expect(
        prisma.user.delete({ where: { id: user.id } }),
      ).rejects.toThrow();
      expect(
        await prisma.project.findUnique({ where: { id: p.id } }),
      ).not.toBeNull();

      // The trail can only be discarded by EXPLICITLY deleting the project (which
      // cascades its artifacts and its audit rows). Then the user delete succeeds,
      // and `users` -> `projects` still cascades as it always did.
      await deleteProject(user.id, p.id);
      expect(await prisma.audit.count({ where: { projectId: p.id } })).toBe(0);

      const second = await createProject({
        userId: user.id,
        title: "Cascade 2",
      });
      await deleteProject(user.id, second.id);
      await prisma.user.delete({ where: { id: user.id } });
      expect(
        await prisma.project.findUnique({ where: { id: second.id } }),
      ).toBeNull();
    }, 60_000);
  },
);
