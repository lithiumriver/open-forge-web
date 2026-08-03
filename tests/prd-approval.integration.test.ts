import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * PRD Chat Phases 2 & 3 (live DB): versioned PRD artifacts, the section splice, and
 * THE APPROVAL GATE — all really persisted.
 *
 * The Anthropic call is not involved here: what is under test is what survives in
 * Postgres — that an edit creates version N+1 with the prior version still retrievable,
 * that a section regeneration writes back a document whose other sections are
 * byte-identical, that approval writes an `artifact_approved` audit row (actor, action,
 * timestamp, version) IN THE SAME TRANSACTION as the `draft -> prd_ready` transition,
 * and that the pipeline guard really refuses/allows on that persisted state.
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

const CONTAINER = "forge-prd-pgtest";
const HOST_PORT = 55452;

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

/** A PRD in the shape the skill produces — `---` rules, sub-headings, a code fence. */
const PRD_BODY =
  "# Forge Web\n\n" +
  "## 1. Overview\n\nThe original overview.\n\n---\n\n" +
  "## 2. Version History\n\n| Version | Date |\n|---|---|\n| 1.0 | today |\n\n---\n\n" +
  "## 3. Goals and Non-Goals\n\n### 3.1 Goals\n\n- Ship v1\n\n```md\n## 1. Not a section\n```\n";

describe.skipIf(!enabled)(
  "PRD Chat Phases 2 & 3 — versions, splice, approval gate (live DB)",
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
      // PRD Chat Phases 2/3 add NO migration — they compose the existing artifacts +
      // audit + projects schema. This applies every prior migration in order.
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

    /** What a completed generation persists (the stream's `persist` step). */
    async function saveGeneratedPrd(
      userId: string,
      projectId: string,
      body: string,
    ) {
      const { saveArtifact } = await import("@/lib/projects/artifacts");
      return saveArtifact(userId, projectId, {
        kind: "prd",
        name: "prd",
        body,
      });
    }

    it("edits save as a NEW version; the prior version is still retrievable and the PRD survives reload (§6 #2)", async () => {
      const { getArtifactHistory, getArtifactVersion, getCurrentArtifact } =
        await import("@/lib/projects/artifacts");
      const { user, project } = await seedProject("prd-versions");

      const v1 = await saveGeneratedPrd(user.id, project.id, PRD_BODY);
      expect(v1.version).toBe(1);

      const edited = PRD_BODY.replace(
        "The original overview.",
        "My hand-edited overview.",
      );
      const v2 = await saveGeneratedPrd(user.id, project.id, edited);
      expect(v2.version).toBe(2);

      // The CURRENT PRD is the edit — and it survives a fresh read.
      const current = await getCurrentArtifact(user.id, project.id, "prd");
      expect(current?.version).toBe(2);
      expect(current?.body).toContain("My hand-edited overview.");

      // The prior version was RETAINED, not overwritten (append-only).
      const v1Again = await getArtifactVersion(user.id, project.id, "prd", 1);
      expect(v1Again?.body).toBe(PRD_BODY);
      expect(
        (await getArtifactHistory(user.id, project.id, "prd")).map(
          (a) => a.version,
        ),
      ).toEqual([2, 1]);
    }, 30_000);

    it("a section regeneration persists a document whose OTHER sections are byte-identical (§6 #3)", async () => {
      const { getCurrentArtifact } = await import("@/lib/projects/artifacts");
      const { findSection, spliceSection } = await import("@/lib/prd/sections");
      const { user, project } = await seedProject("prd-splice");

      await saveGeneratedPrd(user.id, project.id, PRD_BODY);

      // What `streamPrdSectionRegeneration` does on completion: splice + save.
      const spliced = spliceSection(
        PRD_BODY,
        1,
        "## 1. Overview\n\nA much sharper overview.",
      );
      const v2 = await saveGeneratedPrd(user.id, project.id, spliced);
      expect(v2.version).toBe(2);

      const stored = await getCurrentArtifact(user.id, project.id, "prd");
      const body = stored!.body;

      expect(findSection(body, 1)!.text).toContain("A much sharper overview.");
      // Sections 2 and 3 came back out of Postgres byte-for-byte unchanged —
      // including the table and the fenced `## 1. Not a section`.
      expect(findSection(body, 2)!.text).toBe(findSection(PRD_BODY, 2)!.text);
      expect(findSection(body, 3)!.text).toBe(findSection(PRD_BODY, 3)!.text);
      expect(body).toContain("## 1. Not a section");
    }, 30_000);

    it("approval writes the audit row AND the state transition — both really persisted", async () => {
      const { prisma } = await import("@/lib/db");
      const { approvePrd } = await import("@/lib/prd/approval");
      const { user, project } = await seedProject("prd-approve");

      await saveGeneratedPrd(user.id, project.id, PRD_BODY);
      expect(project.status).toBe("draft");

      const before = new Date();
      const result = await approvePrd(user.id, project.id);
      expect(result.project.status).toBe("prd_ready");

      // The transition really landed in the projects table.
      const reloaded = await prisma.project.findUnique({
        where: { id: project.id },
      });
      expect(reloaded?.status).toBe("prd_ready");

      // The approval audit row: WHO, WHAT, WHEN, and WHICH VERSION.
      const approval = await prisma.audit.findFirst({
        where: { projectId: project.id, action: "artifact_approved" },
      });
      expect(approval).not.toBeNull();
      expect(approval!.userId).toBe(user.id); // the ACTOR
      expect(approval!.details).toEqual({
        kind: "prd",
        name: "prd",
        version: 1,
      });
      expect(approval!.createdAt.getTime()).toBeGreaterThanOrEqual(
        before.getTime() - 1_000,
      );

      // ...and the transition it rode with, in the same transaction.
      const statusChange = await prisma.audit.findFirst({
        where: { projectId: project.id, action: "status_changed" },
      });
      expect(statusChange?.details).toEqual({
        from: "draft",
        to: "prd_ready",
      });
    }, 30_000);

    it("the pipeline guard REFUSES before approval, ALLOWS after, and RE-LOCKS on a later edit (§6 #4)", async () => {
      const { approvePrd, assertPrdApproved } =
        await import("@/lib/prd/approval");
      const { PrdNotApprovedError } = await import("@/lib/prd/errors");
      const { user, project } = await seedProject("prd-gate");

      // No PRD at all -> locked.
      await expect(
        assertPrdApproved(user.id, project.id),
      ).rejects.toBeInstanceOf(PrdNotApprovedError);

      // A PRD, but unapproved -> still locked.
      await saveGeneratedPrd(user.id, project.id, PRD_BODY);
      await expect(
        assertPrdApproved(user.id, project.id),
      ).rejects.toBeInstanceOf(PrdNotApprovedError);

      // Approved -> the next stage may run.
      await approvePrd(user.id, project.id);
      const state = await assertPrdApproved(user.id, project.id);
      expect(state).toMatchObject({
        approved: true,
        approvedVersion: 1,
        currentVersion: 1,
        status: "prd_ready",
      });

      // Edited after approval -> version 2 is unapproved, so the pipeline RE-LOCKS.
      await saveGeneratedPrd(user.id, project.id, `${PRD_BODY}\n\nEdited.\n`);
      await expect(
        assertPrdApproved(user.id, project.id),
      ).rejects.toBeInstanceOf(PrdNotApprovedError);

      // Approving again unlocks it.
      await approvePrd(user.id, project.id);
      expect(await assertPrdApproved(user.id, project.id)).toMatchObject({
        approved: true,
        approvedVersion: 2,
      });
    }, 30_000);

    it("a NON-OWNER can neither approve nor pass the guard (404)", async () => {
      const { prisma } = await import("@/lib/db");
      const { approvePrd, assertPrdApproved } =
        await import("@/lib/prd/approval");
      const { ProjectNotFoundError } = await import("@/lib/projects/errors");
      const { user, project } = await seedProject("prd-owner");
      const { user: intruder } = await seedProject("prd-intruder");

      await saveGeneratedPrd(user.id, project.id, PRD_BODY);

      await expect(approvePrd(intruder.id, project.id)).rejects.toBeInstanceOf(
        ProjectNotFoundError,
      );
      await expect(
        assertPrdApproved(intruder.id, project.id),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);

      // The intruder's failed approval left NOTHING behind.
      const audits = await prisma.audit.findMany({
        where: { projectId: project.id, action: "artifact_approved" },
      });
      expect(audits).toHaveLength(0);
      const untouched = await prisma.project.findUnique({
        where: { id: project.id },
      });
      expect(untouched?.status).toBe("draft");
    }, 30_000);
  },
);
