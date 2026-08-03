import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * PIPELINE ACCEPTANCE SUITE — LIVE DB (feature §7 Acceptance / §6 Testing Strategy).
 *
 * The persistence + real-transition + audit-row proofs for the decompose key scenarios,
 * run against a REAL Postgres so the "what survives in the database" claims are checked
 * end to end. The Anthropic call is not involved: what a completed generation persists
 * (the stream's `persist` step) is reproduced with the SAME pure parser the route uses.
 *
 *   §7 #1 — an approved PRD's decomposition persists 1 vision + N feature artifacts (v1).
 *   §7 #3 — the decompose stage's approval writes an artifact_approved audit AND advances
 *           the state machine, transactionally; the guard refuses before approval;
 *           non-owner 404.
 *
 * Gating mirrors the other DB suites:
 *   - RUN_DB_TESTS unset   -> skipped.
 *   - RUN_DB_TESTS=docker  -> ephemeral `postgres:17` container (needs Docker).
 *   - RUN_DB_TESTS=1       -> use the DATABASE_URL already in the env (CI single-DB mode).
 */

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

const mode = process.env.RUN_DB_TESTS;
const enabled = Boolean(mode);
const useDocker = mode === "docker";

const CONTAINER = "forge-acceptance-pgtest";
const HOST_PORT = 55455;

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

/** A canonical `forge-decompose-prd`-shaped output: 1 vision + 2 feature docs. */
const DECOMP =
  "<!-- file: docs/product-vision.md -->\n" +
  "# Product Vision: Forge Web\n\nCross-cutting concerns.\n\n---\n\n" +
  "<!-- file: docs/features/authentication.md -->\n" +
  "# Feature: Authentication\n\nSign in with Google.\n\n---\n\n" +
  "<!-- file: docs/features/real-time-search.md -->\n" +
  "# Feature: Real-Time Search\n\nSearch as you type.\n";

describe.skipIf(!enabled)(
  "PIPELINE ACCEPTANCE (live DB) — decompose, stage approval",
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
      // Pipeline adds NO migration — vision/feature kinds already exist. Apply all.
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

    /** A project whose PRD is already generated + approved (the pipeline entry state). */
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

    // -----------------------------------------------------------------------
    // ACCEPTANCE #1 — decompose an approved PRD -> vision + >=1 feature (persisted).
    // -----------------------------------------------------------------------
    it("§7 #1: an approved PRD's decomposition persists exactly 1 vision + N feature artifacts at v1", async () => {
      const { getCurrentArtifact, listArtifacts } =
        await import("@/lib/projects/artifacts");
      const { user, project } = await seedApprovedProject("acc-decompose");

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
      expect(features.length).toBeGreaterThanOrEqual(1);
      expect(features.map((f) => f.name).sort()).toEqual([
        "authentication",
        "real-time-search",
      ]);
      expect(features.find((f) => f.name === "authentication")?.body).toContain(
        "Sign in with Google.",
      );
    }, 30_000);

    // -----------------------------------------------------------------------
    // ACCEPTANCE #3 — the decompose stage approved before advancing, and audited.
    // -----------------------------------------------------------------------
    it("§7 #3: the guard REFUSES before approval and ALLOWS after (decompose)", async () => {
      const {
        approveDecomposition,
        assertDecomposeApproved,
        DecomposeNotApprovedError,
      } = await import("@/lib/pipeline");
      const { user, project } = await seedApprovedProject("acc-guards");

      // Nothing generated yet -> the guard is locked.
      await expect(
        assertDecomposeApproved(user.id, project.id),
      ).rejects.toBeInstanceOf(DecomposeNotApprovedError);

      // Generated but unapproved -> still locked.
      await persistDecomposition(user.id, project.id);
      await expect(
        assertDecomposeApproved(user.id, project.id),
      ).rejects.toBeInstanceOf(DecomposeNotApprovedError);

      // Approved -> the decompose guard passes.
      await approveDecomposition(user.id, project.id);
      expect(
        (await assertDecomposeApproved(user.id, project.id)).approved,
      ).toBe(true);
    }, 30_000);

    it("§7 #3: decompose approval writes the audit AND the prd_ready -> decomposed transition, both persisted", async () => {
      const { prisma } = await import("@/lib/db");
      const { approveDecomposition } = await import("@/lib/pipeline");
      const { user, project } = await seedApprovedProject("acc-decomp-audit");

      await persistDecomposition(user.id, project.id);
      const before = new Date();
      const result = await approveDecomposition(user.id, project.id);
      expect(result.project.status).toBe("decomposed");

      expect(
        (await prisma.project.findUnique({ where: { id: project.id } }))
          ?.status,
      ).toBe("decomposed");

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

    it("§7 #3: a NON-OWNER can neither approve nor pass the guard (404)", async () => {
      const { approveDecomposition, assertDecomposeApproved } =
        await import("@/lib/pipeline");
      const { ProjectNotFoundError } = await import("@/lib/projects/errors");
      const { user, project } = await seedApprovedProject("acc-owner");
      const { user: intruder } = await seedApprovedProject("acc-intruder");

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
