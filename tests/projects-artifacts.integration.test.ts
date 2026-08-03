import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { unzipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Projects & State — Phase 2 (live DB): the `artifacts` migration applies cleanly
 * ALONGSIDE the prior users/usage/limit/projects migrations, artifact history
 * survives edits (Open Q#2), RESUME reloads a project at exactly its last
 * checkpoint (PROJ-FR-02, Acceptance §7 #2), a non-owner can neither read nor
 * write another user's artifacts, and export produces a valid zip (§7 #3).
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

const CONTAINER = "forge-artifacts-pgtest";
const HOST_PORT = 55440;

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
    "POSTGRES_PASSWORD=arttest",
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
  return `postgresql://postgres:arttest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)(
  "Projects & State Phase 2 — artifacts, resume, export (live DB)",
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
      // Applies users + usage + monthly_token_limit + projects + artifacts, in
      // order. A failure here IS the "migration applies cleanly alongside the
      // prior migrations" assertion.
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

    it("creates the `artifacts` table with the versioning constraints", async () => {
      const { prisma } = await import("@/lib/db");

      const cols = await prisma.$queryRaw<Array<{ column_name: string }>>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'artifacts'
      `;
      expect(cols.map((c) => c.column_name).sort()).toEqual(
        [
          "id",
          "project_id",
          "kind",
          "name",
          "body",
          "version",
          "is_current",
          "created_at",
          "updated_at",
        ].sort(),
      );

      // The version-integrity guard: one row per (project, kind, name, version).
      const idx = await prisma.$queryRaw<Array<{ indexname: string }>>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'artifacts'
      `;
      const names = idx.map((i) => i.indexname);
      expect(names).toContain("artifacts_project_id_kind_name_version_key");
      expect(names).toContain("artifacts_project_id_is_current_idx");
    }, 30_000);

    it("enforces the unique (project, kind, name, version) constraint in Postgres", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject } = await import("@/lib/projects/repository");

      const user = await prisma.user.create({
        data: { email: `art-uniq-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Uniq" });

      await prisma.artifact.create({
        data: {
          projectId: p.id,
          kind: "prd",
          name: "prd",
          body: "a",
          version: 1,
        },
      });
      // A second row claiming version 1 of the same logical artifact is rejected.
      await expect(
        prisma.artifact.create({
          data: {
            projectId: p.id,
            kind: "prd",
            name: "prd",
            body: "b",
            version: 1,
          },
        }),
      ).rejects.toMatchObject({ code: "P2002" });
    }, 60_000);

    it("keeps artifact HISTORY across edits, with only the newest current (Open Q#2)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject } = await import("@/lib/projects/repository");
      const {
        saveArtifact,
        getCurrentArtifact,
        getArtifactHistory,
        getArtifactVersion,
      } = await import("@/lib/projects/artifacts");

      const user = await prisma.user.create({
        data: { email: `art-hist-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "History" });

      const v1 = await saveArtifact(user.id, p.id, {
        kind: "prd",
        body: "# v1",
      });
      const v2 = await saveArtifact(user.id, p.id, {
        kind: "prd",
        body: "# v2",
      });
      const v3 = await saveArtifact(user.id, p.id, {
        kind: "prd",
        body: "# v3",
      });
      expect([v1.version, v2.version, v3.version]).toEqual([1, 2, 3]);

      // Current is the newest...
      const current = await getCurrentArtifact(user.id, p.id, "prd");
      expect(current?.version).toBe(3);
      expect(current?.body).toBe("# v3");

      // ...and the PRIOR versions are still recoverable.
      const history = await getArtifactHistory(user.id, p.id, "prd");
      expect(history.map((h) => h.version)).toEqual([3, 2, 1]);
      expect(history.filter((h) => h.isCurrent)).toHaveLength(1);

      const recovered = await getArtifactVersion(user.id, p.id, "prd", 1);
      expect(recovered?.body).toBe("# v1");

      // Exactly one current row survives in the DB itself.
      const currentRows = await prisma.artifact.count({
        where: { projectId: p.id, kind: "prd", name: "prd", isCurrent: true },
      });
      expect(currentRows).toBe(1);
    }, 60_000);

    it("RESUMES a project at its last checkpoint in a fresh session (PROJ-FR-02, §7 #2)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, updateProject } =
        await import("@/lib/projects/repository");
      const { saveArtifact } = await import("@/lib/projects/artifacts");
      const { resumeProject } = await import("@/lib/projects/resume");

      const user = await prisma.user.create({
        data: { email: `art-resume-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Resumable" });

      // Work the project forward, writing artifacts as it advances.
      await saveArtifact(user.id, p.id, { kind: "prd", body: "# The PRD" });
      await updateProject(user.id, p.id, { status: "prd_ready" });
      await saveArtifact(user.id, p.id, {
        kind: "vision",
        body: "# The Vision",
      });
      await saveArtifact(user.id, p.id, {
        kind: "feature",
        name: "projects-state",
        body: "# Projects & State",
      });
      await updateProject(user.id, p.id, { status: "decomposed" });
      // An edit — the PRD is now at v2.
      await saveArtifact(user.id, p.id, {
        kind: "prd",
        body: "# The PRD (revised)",
      });

      // --- A NEW SESSION reloads the project by id, with nothing cached. ---
      const checkpoint = await resumeProject(user.id, p.id);

      // Lands on exactly the persisted checkpoint.
      expect(checkpoint.status).toBe("decomposed");
      expect(checkpoint.project.title).toBe("Resumable");
      expect(checkpoint.errorMessage).toBeNull();
      // ...with the CURRENT version of every artifact.
      expect(checkpoint.artifacts).toHaveLength(3);
      const prd = checkpoint.artifacts.find((a) => a.kind === "prd");
      expect(prd?.version).toBe(2);
      expect(prd?.body).toBe("# The PRD (revised)");
      expect(checkpoint.artifacts.map((a) => a.kind).sort()).toEqual([
        "feature",
        "prd",
        "vision",
      ]);
      // ...and the legal next steps from the state machine (`decomposed` is a
      // terminal deliverable; the build lifecycle was removed).
      expect(checkpoint.nextStatuses).toEqual(["prd_ready"]);
    }, 60_000);

    it("denies user B any read/write of user A's artifacts (404-equivalent)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject } = await import("@/lib/projects/repository");
      const {
        saveArtifact,
        listArtifacts,
        getCurrentArtifact,
        getArtifactHistory,
        getArtifactVersion,
      } = await import("@/lib/projects/artifacts");
      const { resumeProject } = await import("@/lib/projects/resume");
      const { ProjectNotFoundError } = await import("@/lib/projects/errors");

      const stamp = Date.now();
      const userA = await prisma.user.create({
        data: { email: `art-a-${stamp}@acme.com` },
      });
      const userB = await prisma.user.create({
        data: { email: `art-b-${stamp}@acme.com` },
      });
      const p = await createProject({ userId: userA.id, title: "A's project" });
      await saveArtifact(userA.id, p.id, {
        kind: "prd",
        body: "# A's secret PRD",
      });

      // Every artifact entry point rejects the non-owner.
      await expect(listArtifacts(userB.id, p.id)).rejects.toBeInstanceOf(
        ProjectNotFoundError,
      );
      await expect(
        getCurrentArtifact(userB.id, p.id, "prd"),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
      await expect(
        getArtifactHistory(userB.id, p.id, "prd"),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
      await expect(
        getArtifactVersion(userB.id, p.id, "prd", 1),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
      await expect(resumeProject(userB.id, p.id)).rejects.toBeInstanceOf(
        ProjectNotFoundError,
      );
      // ...including WRITES.
      await expect(
        saveArtifact(userB.id, p.id, { kind: "prd", body: "hijacked" }),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);

      // A's artifact is untouched: still one version, still A's body.
      const mine = await listArtifacts(userA.id, p.id);
      expect(mine).toHaveLength(1);
      expect(mine[0]!.body).toBe("# A's secret PRD");
      expect(mine[0]!.version).toBe(1);
    }, 60_000);

    it("exports the persisted project as a valid zip of its current artifacts (§7 #3)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject } = await import("@/lib/projects/repository");
      const { saveArtifact, listArtifacts } =
        await import("@/lib/projects/artifacts");
      const { exportProjectZip, projectZipFilename } =
        await import("@/lib/projects/export");

      const user = await prisma.user.create({
        data: { email: `art-zip-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Forge Web" });

      await saveArtifact(user.id, p.id, { kind: "prd", body: "# PRD v1" });
      await saveArtifact(user.id, p.id, { kind: "prd", body: "# PRD v2" });
      await saveArtifact(user.id, p.id, { kind: "vision", body: "# Vision" });
      await saveArtifact(user.id, p.id, {
        kind: "feature",
        name: "prd-chat",
        body: "# PRD Chat",
      });
      await saveArtifact(user.id, p.id, {
        kind: "agent",
        name: "frontend-engineer",
        body: "# frontend-engineer",
      });

      const zip = exportProjectZip(await listArtifacts(user.id, p.id));
      const entries = unzipSync(zip);

      expect(Object.keys(entries).sort()).toEqual(
        [
          "docs/PRD.md",
          "docs/product-vision.md",
          "docs/features/prd-chat.md",
          ".claude/agents/frontend-engineer.md",
        ].sort(),
      );
      // The zip carries the CURRENT version of the PRD, not the stale v1.
      expect(new TextDecoder().decode(entries["docs/PRD.md"]!)).toBe(
        "# PRD v2",
      );
      expect(projectZipFilename(p.title)).toBe("forge-web-docs.zip");
    }, 60_000);

    it("cascades artifact deletion when the project is deleted", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, deleteProject } =
        await import("@/lib/projects/repository");
      const { saveArtifact } = await import("@/lib/projects/artifacts");

      const user = await prisma.user.create({
        data: { email: `art-cascade-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Cascade" });
      await saveArtifact(user.id, p.id, { kind: "prd", body: "# doomed" });

      await deleteProject(user.id, p.id);
      expect(await prisma.artifact.count({ where: { projectId: p.id } })).toBe(
        0,
      );
    }, 60_000);
  },
);
