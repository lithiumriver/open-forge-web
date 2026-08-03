import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { strFromU8, unzipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Projects & State — ACCEPTANCE SUITE, LIVE DB (feature §6/§7).
 *
 * The sibling `projects-state-acceptance.test.ts` proves the same four key
 * scenarios against an in-memory stand-in. This file proves them against REAL
 * POSTGRES, with the migrations applied exactly as production applies them —
 * which is what makes Acceptance §7 #1 ("projects, artifacts and progress persist
 * per user and SURVIVE RESTARTS") a fact rather than a claim about a fake:
 *
 *   1. Reload resumes at the last checkpoint — across a genuine RECONNECT: the
 *      Prisma client is disconnected and thrown away, every module is reset, and
 *      a BRAND-NEW client (new pg pool, new connection) reads the project back.
 *      Nothing but what Postgres persisted can survive that boundary.
 *   2. Per-user scoping — user B cannot read or write A's project, artifacts,
 *      checkpoint, export or trail; all raise `ProjectNotFoundError` (-> 404).
 *   3. Export — Markdown verbatim; the zip is a real archive (PK magic) that
 *      round-trips back to the exact stored bodies.
 *   4. Approvals — `artifact_approved` records actor/action/timestamp; the wired
 *      actions (`status_changed`, `artifact_saved`) are written transactionally;
 *      the trail is append-only and owner-scoped.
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

const CONTAINER = "forge-projstate-accept-pgtest";
const HOST_PORT = 55444;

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
  return `postgresql://postgres:accepttest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

/** The `lib/db` singleton is cached on `globalThis` outside production. */
const globalForPrisma = globalThis as unknown as { prisma?: unknown };

/**
 * Simulate a RESTART / a brand-new session: close the current connection pool,
 * evict the cached client, and drop every module instance. The next import of
 * `@/lib/db` constructs a fresh `PrismaClient` with a fresh pg pool — so anything
 * a subsequent read returns came out of Postgres, not out of process memory.
 */
async function reconnect(): Promise<void> {
  const { prisma } = await import("@/lib/db");
  await prisma.$disconnect();
  delete globalForPrisma.prisma;
  vi.resetModules();
}

describe.skipIf(!enabled)("Projects & State — acceptance (live DB)", () => {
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
    // users + usage + monthly_token_limit + projects + artifacts + audit.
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

  /** A user + a project advanced to `prd_ready`, with a v2 PRD, vision, feature. */
  async function seed(label: string) {
    const { prisma } = await import("@/lib/db");
    const { createProject, updateProject } =
      await import("@/lib/projects/repository");
    const { saveArtifact } = await import("@/lib/projects/artifacts");

    const user = await prisma.user.create({
      data: { email: `acc-${label}-${Date.now()}@acme.com` },
    });
    const project = await createProject({
      userId: user.id,
      title: "Forge Web",
    });
    await updateProject(user.id, project.id, { status: "prd_ready" });
    await saveArtifact(user.id, project.id, { kind: "prd", body: "# PRD v1" });
    await saveArtifact(user.id, project.id, {
      kind: "prd",
      body: "# PRD v2 (current)",
    });
    await saveArtifact(user.id, project.id, {
      kind: "vision",
      body: "# Product Vision",
    });
    await saveArtifact(user.id, project.id, {
      kind: "feature",
      name: "projects-state",
      body: "# Projects & State",
    });
    return { userId: user.id, projectId: project.id };
  }

  // =======================================================================
  // §7 #1/#2 — a reload resumes at exactly the last checkpoint.
  // =======================================================================

  it("resumes at the LAST CHECKPOINT after a real reconnect (§7 #1/#2, PROJ-US-01)", async () => {
    const { userId, projectId } = await seed("resume");

    // A step failed after `prd_ready` — an overlay on the status, not a state.
    {
      const { prisma } = await import("@/lib/db");
      await prisma.project.update({
        where: { id: projectId },
        data: { errorMessage: "Decomposition failed: rate limited" },
      });
    }

    // ---- RESTART: new client, new pool, no module state ------------------
    await reconnect();
    const { resumeProject } = await import("@/lib/projects/resume");

    const checkpoint = await resumeProject(userId, projectId);

    // The persisted status IS the checkpoint.
    expect(checkpoint.status).toBe("prd_ready");
    expect(checkpoint.project.id).toBe(projectId);
    expect(checkpoint.project.title).toBe("Forge Web");
    // The pending error survived the restart, so the user can still retry.
    expect(checkpoint.errorMessage).toBe("Decomposition failed: rate limited");
    // Exactly the legal next steps out of `prd_ready` (the build lifecycle was
    // removed; `prd_ready` is a terminal deliverable — decompose or revise only).
    expect([...checkpoint.nextStatuses].sort()).toEqual(
      ["decomposed", "draft"].sort(),
    );

    // The CURRENT version of each artifact — three logical artifacts.
    expect(checkpoint.artifacts).toHaveLength(3);
    const prd = checkpoint.artifacts.find((a) => a.kind === "prd")!;
    expect(prd.version).toBe(2);
    expect(prd.isCurrent).toBe(true);
    expect(prd.body).toBe("# PRD v2 (current)"); // never the stale v1
    expect(checkpoint.artifacts.map((a) => a.kind).sort()).toEqual([
      "feature",
      "prd",
      "vision",
    ]);

    // Prior versions are retained (append-only), just not part of the checkpoint.
    const { getArtifactHistory, getArtifactVersion } =
      await import("@/lib/projects/artifacts");
    const history = await getArtifactHistory(userId, projectId, "prd");
    expect(history.map((h) => h.version)).toEqual([2, 1]);
    const v1 = await getArtifactVersion(userId, projectId, "prd", 1);
    expect(v1!.body).toBe("# PRD v1");
    expect(v1!.isCurrent).toBe(false);
  }, 90_000);

  it("advances the checkpoint through legal transitions and refuses illegal ones", async () => {
    const { prisma } = await import("@/lib/db");
    const { createProject, updateProject } =
      await import("@/lib/projects/repository");
    const { resumeProject } = await import("@/lib/projects/resume");

    const user = await prisma.user.create({
      data: { email: `acc-lifecycle-${Date.now()}@acme.com` },
    });
    const p = await createProject({ userId: user.id, title: "Lifecycle" });

    for (const to of ["prd_ready", "decomposed"] as const) {
      await updateProject(user.id, p.id, { status: to });
      expect((await resumeProject(user.id, p.id)).status).toBe(to);
    }

    // `decomposed` is a terminal deliverable — the only legal next step is a revise
    // back to `prd_ready` (the build lifecycle was removed).
    const done = await resumeProject(user.id, p.id);
    expect(done.nextStatuses).toEqual(["prd_ready"]);
    // Illegal: a jump into the removed build lifecycle is rejected.
    await expect(
      updateProject(user.id, p.id, { status: "agents_ready" }),
    ).rejects.toThrow(/Illegal project status transition/);
    // The refused transition did not move the checkpoint.
    expect((await resumeProject(user.id, p.id)).status).toBe("decomposed");
  }, 90_000);

  // =======================================================================
  // §7 #1 / key scenario #2 — per-user scoping.
  // =======================================================================

  it("lets ONLY the owner reach a project's state, artifacts, export and trail (key scenario #2)", async () => {
    const { prisma } = await import("@/lib/db");
    const { userId: ownerId, projectId } = await seed("scope");

    const intruder = await prisma.user.create({
      data: { email: `acc-intruder-${Date.now()}@acme.com` },
    });

    const { ProjectNotFoundError } = await import("@/lib/projects/errors");
    const { resumeProject } = await import("@/lib/projects/resume");
    const {
      assertOwnedProject,
      getCurrentArtifact,
      listArtifacts,
      saveArtifact,
    } = await import("@/lib/projects/artifacts");
    const { listAudit } = await import("@/lib/projects/audit");
    const {
      createProject,
      deleteProject,
      getProject,
      listProjects,
      updateProject,
    } = await import("@/lib/projects/repository");

    // Reads.
    expect(await getProject(intruder.id, projectId)).toBeNull();
    for (const attempt of [
      () => resumeProject(intruder.id, projectId),
      () => listArtifacts(intruder.id, projectId),
      () => getCurrentArtifact(intruder.id, projectId, "prd"),
      () => listAudit(intruder.id, projectId),
      // The export route's gate (both the md and zip paths pass through it).
      () => assertOwnedProject(intruder.id, projectId),
      // Writes.
      () =>
        saveArtifact(intruder.id, projectId, {
          kind: "prd",
          body: "# Hijacked",
        }),
      () => updateProject(intruder.id, projectId, { status: "decomposed" }),
      () => deleteProject(intruder.id, projectId),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(ProjectNotFoundError);
    }

    // Not one of those writes landed.
    const after = await resumeProject(ownerId, projectId);
    expect(after.status).toBe("prd_ready");
    expect(after.artifacts.find((a) => a.kind === "prd")!.body).toBe(
      "# PRD v2 (current)",
    );
    expect(await prisma.artifact.count({ where: { projectId } })).toBe(4);

    // A project that truly does not exist fails IDENTICALLY — the foreign one's
    // existence is never disclosed (SP-06).
    await expect(
      resumeProject(intruder.id, "00000000-0000-4000-8000-000000000000"),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);

    // And B's own listing never contains A's rows.
    await createProject({ userId: intruder.id, title: "B's own" });
    const theirs = await listProjects(intruder.id);
    expect(theirs.map((p) => p.title)).toEqual(["B's own"]);
    expect(theirs.every((p) => p.userId === intruder.id)).toBe(true);
  }, 90_000);

  // =======================================================================
  // §7 #3 — export.
  // =======================================================================

  it("exports valid Markdown and a REAL zip that round-trips (§7 #3)", async () => {
    const { userId, projectId } = await seed("export");
    const { listArtifacts, saveArtifact } =
      await import("@/lib/projects/artifacts");
    const {
      artifactPath,
      exportArtifactMarkdown,
      exportProjectZip,
      projectZipFilename,
    } = await import("@/lib/projects/export");

    await saveArtifact(userId, projectId, {
      kind: "agent",
      name: "qa-test-engineer",
      body: "# QA agent\n\nRöle with ünicode ✅\n",
    });

    const artifacts = await listArtifacts(userId, projectId);
    expect(artifacts).toHaveLength(4); // prd + vision + feature + agent

    // --- Markdown: the stored body, verbatim.
    const prd = artifacts.find((a) => a.kind === "prd")!;
    const md = exportArtifactMarkdown(prd);
    expect(md.filename).toBe("PRD.md");
    expect(md.contentType).toBe("text/markdown; charset=utf-8");
    expect(md.body).toBe("# PRD v2 (current)");

    // --- Zip: real bytes, round-tripped back to the same bodies.
    const zip = exportProjectZip(artifacts);
    expect([...zip.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]); // PK\x03\x04

    const unpacked = unzipSync(zip);
    expect(Object.keys(unpacked).sort()).toEqual(
      [
        ".claude/agents/qa-test-engineer.md",
        "docs/PRD.md",
        "docs/features/projects-state.md",
        "docs/product-vision.md",
      ].sort(),
    );
    for (const artifact of artifacts) {
      expect(
        strFromU8(unpacked[artifactPath(artifact.kind, artifact.name)]!),
      ).toBe(artifact.body);
    }
    // The CURRENT version of the PRD, not the superseded one.
    expect(strFromU8(unpacked["docs/PRD.md"]!)).toBe("# PRD v2 (current)");
    expect(projectZipFilename("Forge Web")).toBe("forge-web-docs.zip");
  }, 90_000);

  // =======================================================================
  // §7 #4 — approvals and actions in the audit trail.
  // =======================================================================

  it("records an APPROVAL with actor, action and timestamp (key scenario #4, SP-06)", async () => {
    const { userId, projectId } = await seed("approve");
    const { getCurrentArtifact } = await import("@/lib/projects/artifacts");
    const { listAudit, recordAudit } = await import("@/lib/projects/audit");

    const prd = (await getCurrentArtifact(userId, projectId, "prd"))!;

    const before = new Date();
    // The one-liner every future approval checkpoint will call.
    await recordAudit({
      projectId,
      userId,
      action: "artifact_approved",
      details: { kind: prd.kind, name: prd.name, version: prd.version },
    });

    const { entries } = await listAudit(userId, projectId);
    const approval = entries.find((e) => e.action === "artifact_approved")!;
    expect(approval).toBeDefined();
    expect(approval.userId).toBe(userId); // WHO
    expect(approval.action).toBe("artifact_approved"); // WHAT
    expect(approval.createdAt).toBeInstanceOf(Date); // WHEN (server clock)
    expect(approval.createdAt.getTime()).toBeGreaterThanOrEqual(
      before.getTime() - 1000,
    );
    expect(approval.details).toEqual({ kind: "prd", name: "prd", version: 2 });
    expect(approval.projectId).toBe(projectId);

    // The approval survives a restart, like everything else on the trail.
    await reconnect();
    const { listAudit: freshListAudit } = await import("@/lib/projects/audit");
    const reread = await freshListAudit(userId, projectId);
    expect(
      reread.entries.filter((e) => e.action === "artifact_approved"),
    ).toHaveLength(1);
  }, 90_000);

  it("writes status_changed / artifact_saved transactionally, append-only and owner-scoped (§7 #4)", async () => {
    const { prisma } = await import("@/lib/db");
    const { userId, projectId } = await seed("trail");
    const { saveArtifact } = await import("@/lib/projects/artifacts");
    const { listAudit } = await import("@/lib/projects/audit");
    const { ProjectNotFoundError } = await import("@/lib/projects/errors");

    // What `seed` already did: create, one transition, four saves.
    const first = (await listAudit(userId, projectId, { order: "asc" }))
      .entries;
    expect(first.map((e) => e.action)).toEqual([
      "project_created",
      "status_changed",
      "artifact_saved",
      "artifact_saved",
      "artifact_saved",
      "artifact_saved",
    ]);
    expect(first[1]!.details).toEqual({ from: "draft", to: "prd_ready" });
    expect(first[2]!.details).toEqual({ kind: "prd", name: "prd", version: 1 });
    expect(first[3]!.details).toEqual({ kind: "prd", name: "prd", version: 2 });
    expect(first.every((e) => e.userId === userId)).toBe(true);
    // The body is never copied into the trail (SP-07).
    expect(JSON.stringify(first)).not.toContain("# PRD v2");

    // Every stored artifact version has exactly one `artifact_saved` row: the
    // save and its audit entry share a transaction, so they cannot diverge.
    const versions = await prisma.artifact.count({ where: { projectId } });
    expect(versions).toBe(
      first.filter((e) => e.action === "artifact_saved").length,
    );

    // APPEND-ONLY: another save adds a row; the earlier rows are untouched.
    const snapshot = JSON.stringify(first);
    await saveArtifact(userId, projectId, { kind: "prd", body: "# PRD v3" });
    const second = (await listAudit(userId, projectId, { order: "asc" }))
      .entries;
    expect(second).toHaveLength(first.length + 1);
    expect(JSON.stringify(second.slice(0, first.length))).toBe(snapshot);
    expect(second.at(-1)!.details).toEqual({
      kind: "prd",
      name: "prd",
      version: 3,
    });

    // OWNER-SCOPED: another user cannot read this trail at all.
    const intruder = await prisma.user.create({
      data: { email: `acc-trail-intruder-${Date.now()}@acme.com` },
    });
    await expect(listAudit(intruder.id, projectId)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
  }, 90_000);
});
