import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Pipeline Phase 1 — Decompose (live DB): the decomposition artifacts (vision +
 * features) and the approval checkpoint, all really persisted.
 *
 * The Anthropic call is not involved: what is under test is what survives in Postgres —
 * that a completed decomposition persists a `vision` version + one `feature` version per
 * feature, that approval writes an `artifact_approved` audit row (actor, action,
 * timestamp, versions) IN THE SAME TRANSACTION as the `prd_ready -> decomposed`
 * transition, and that the read side returns the vision + features at their current
 * versions.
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

const CONTAINER = "forge-decompose-pgtest";
const HOST_PORT = 55453;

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
    "POSTGRES_PASSWORD=prdtest",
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
  return `postgresql://postgres:prdtest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

const PRD_BODY =
  "# Forge Web\n\n## 1. Overview\n\nA PRD assistant.\n\n---\n\n## 2. Goals\n\n- Ship it.\n";

/** A canonical, skill-shaped decomposition — file markers + `#` document headings. */
const DECOMP =
  "<!-- file: docs/product-vision.md -->\n" +
  "# Product Vision: Forge Web\n\nCross-cutting concerns.\n\n---\n\n" +
  "<!-- file: docs/features/authentication.md -->\n" +
  "# Feature: Authentication\n\nSign in with Google.\n\n---\n\n" +
  "<!-- file: docs/features/real-time-search.md -->\n" +
  "# Feature: Real-Time Search\n\nSearch as you type.\n";

describe.skipIf(!enabled)(
  "Pipeline Phase 1 — Decompose artifacts + approval (live DB)",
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
      // Pipeline Phase 1 adds NO migration — it composes the existing artifacts + audit
      // + projects schema (vision/feature kinds already exist). Apply every migration.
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

    /** A project whose PRD is already generated + approved (the decompose entry state). */
    async function seedApprovedProject(label: string) {
      const { prisma } = await import("@/lib/db");
      const { createProject } = await import("@/lib/projects/repository");
      const { saveArtifact } = await import("@/lib/projects/artifacts");
      const { approvePrd } = await import("@/lib/prd/approval");

      const user = await prisma.user.create({
        data: { email: `${label}-${Date.now()}-${Math.random()}@acme.com` },
      });
      const project = await createProject({ userId: user.id, title: label });
      await saveArtifact(user.id, project.id, {
        kind: "prd",
        name: "prd",
        body: PRD_BODY,
      });
      await approvePrd(user.id, project.id);
      return { user, project };
    }

    /** What a completed decomposition persists (the stream's `persist` step). */
    async function persistDecomposition(userId: string, projectId: string) {
      const { parseDecomposition } = await import("@/lib/pipeline");
      const { saveArtifact } = await import("@/lib/projects/artifacts");
      const { vision, features } = parseDecomposition(DECOMP);
      await saveArtifact(userId, projectId, {
        kind: "vision",
        name: "product-vision",
        body: vision,
      });
      for (const feature of features) {
        await saveArtifact(userId, projectId, {
          kind: "feature",
          name: feature.slug,
          body: feature.body,
        });
      }
      return { vision, features };
    }

    it("persists the vision + feature artifacts at version 1, retrievable at their current versions", async () => {
      const { getCurrentArtifact, listArtifacts } =
        await import("@/lib/projects/artifacts");
      const { user, project } = await seedApprovedProject("decompose-persist");

      await persistDecomposition(user.id, project.id);

      const vision = await getCurrentArtifact(
        user.id,
        project.id,
        "vision",
        "product-vision",
      );
      expect(vision?.version).toBe(1);
      expect(vision?.body).toContain("# Product Vision: Forge Web");

      const features = (await listArtifacts(user.id, project.id)).filter(
        (a) => a.kind === "feature",
      );
      expect(features.map((f) => f.name).sort()).toEqual([
        "authentication",
        "real-time-search",
      ]);
      const auth = features.find((f) => f.name === "authentication");
      expect(auth?.body).toContain("Sign in with Google.");
    }, 30_000);

    it("approval writes the audit row AND the prd_ready -> decomposed transition — both really persisted", async () => {
      const { prisma } = await import("@/lib/db");
      const { approveDecomposition } = await import("@/lib/pipeline/approval");
      const { user, project } = await seedApprovedProject("decompose-approve");

      await persistDecomposition(user.id, project.id);

      const before = new Date();
      const result = await approveDecomposition(user.id, project.id);
      expect(result.project.status).toBe("decomposed");

      const reloaded = await prisma.project.findUnique({
        where: { id: project.id },
      });
      expect(reloaded?.status).toBe("decomposed");

      const approval = await prisma.audit.findFirst({
        where: {
          projectId: project.id,
          action: "artifact_approved",
          details: { path: ["kind"], equals: "decompose" },
        },
      });
      expect(approval).not.toBeNull();
      expect(approval!.userId).toBe(user.id);
      expect(approval!.createdAt.getTime()).toBeGreaterThanOrEqual(
        before.getTime() - 1_000,
      );

      const statusChange = await prisma.audit.findFirst({
        where: {
          projectId: project.id,
          action: "status_changed",
          details: { path: ["to"], equals: "decomposed" },
        },
      });
      expect(statusChange?.details).toEqual({
        from: "prd_ready",
        to: "decomposed",
      });
    }, 30_000);

    it("the read side returns the vision + features, and the guard refuses/allows on persisted state", async () => {
      const {
        approveDecomposition,
        assertDecomposeApproved,
        getDecomposition,
      } = await import("@/lib/pipeline/approval");
      const { DecomposeNotApprovedError } =
        await import("@/lib/pipeline/errors");
      const { user, project } = await seedApprovedProject("decompose-read");

      // No decomposition yet -> locked.
      await expect(
        assertDecomposeApproved(user.id, project.id),
      ).rejects.toBeInstanceOf(DecomposeNotApprovedError);

      await persistDecomposition(user.id, project.id);

      // Generated but unapproved -> still locked, and the read side shows it.
      const view = await getDecomposition(user.id, project.id);
      expect(view.vision?.body).toContain("# Product Vision");
      expect(view.features.map((f) => f.name)).toEqual([
        "authentication",
        "real-time-search",
      ]);
      expect(view.approval.approved).toBe(false);
      await expect(
        assertDecomposeApproved(user.id, project.id),
      ).rejects.toBeInstanceOf(DecomposeNotApprovedError);

      // Approved -> the guard passes and the read side reflects it.
      await approveDecomposition(user.id, project.id);
      const state = await assertDecomposeApproved(user.id, project.id);
      expect(state.approved).toBe(true);
      expect(
        (await getDecomposition(user.id, project.id)).approval.approved,
      ).toBe(true);
    }, 30_000);

    it("a NON-OWNER can neither approve nor pass the guard (404)", async () => {
      const { approveDecomposition, assertDecomposeApproved } =
        await import("@/lib/pipeline/approval");
      const { ProjectNotFoundError } = await import("@/lib/projects/errors");
      const { user, project } = await seedApprovedProject("decompose-owner");
      const { user: intruder } =
        await seedApprovedProject("decompose-intruder");

      await persistDecomposition(user.id, project.id);

      await expect(
        approveDecomposition(intruder.id, project.id),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
      await expect(
        assertDecomposeApproved(intruder.id, project.id),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
    }, 30_000);
  },
);
