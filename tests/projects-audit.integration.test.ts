import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Projects & State — Phase 3 (live DB): the AUDIT LOG (PROJ-FR-04, SP-06/SP-07,
 * Acceptance §7 #4 — "a per-project audit log records approvals and actions";
 * key scenario #4 — "each approval writes an audit entry with actor, action and
 * timestamp").
 *
 * Proves against real Postgres that:
 *   - the `audit` migration applies cleanly ALONGSIDE all five prior migrations;
 *   - a real STATUS TRANSITION and a real ARTIFACT SAVE each write a correct row;
 *   - an approval (the seam's primary intended use) records actor/action/time;
 *   - the trail is per-project and OWNER-SCOPED (user B gets a 404-equivalent);
 *   - the FK semantics behave as designed: deleting a PROJECT cascades its trail,
 *     while deleting a USER whose id still appears in `audit` is REFUSED.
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

const CONTAINER = "forge-audit-pgtest";
const HOST_PORT = 55442;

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
    "POSTGRES_PASSWORD=audittest",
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
  return `postgresql://postgres:audittest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

describe.skipIf(!enabled)(
  "Projects & State Phase 3 — audit log (live DB)",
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
      // Applies users + usage + monthly_token_limit + projects + artifacts + audit,
      // in order. A failure here IS the "the audit migration applies cleanly
      // alongside ALL prior migrations" assertion.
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

    it("creates the `audit` table with its columns, indexes and FK actions", async () => {
      const { prisma } = await import("@/lib/db");

      const cols = await prisma.$queryRaw<Array<{ column_name: string }>>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'audit'
      `;
      expect(cols.map((c) => c.column_name).sort()).toEqual(
        [
          "id",
          "project_id",
          "user_id",
          "action",
          "details",
          "created_at",
        ].sort(),
      );

      // The audit-log view's query: one project's trail, in time order.
      const idx = await prisma.$queryRaw<Array<{ indexname: string }>>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'audit'
      `;
      expect(idx.map((i) => i.indexname)).toContain(
        "audit_project_id_created_at_idx",
      );

      // The FK semantics the trail's integrity rests on (see schema.prisma).
      const fks = await prisma.$queryRaw<
        Array<{ constraint_name: string; delete_rule: string }>
      >`
        SELECT rc.constraint_name, rc.delete_rule
        FROM information_schema.referential_constraints rc
        JOIN information_schema.table_constraints tc
          ON tc.constraint_name = rc.constraint_name
        WHERE tc.table_name = 'audit'
      `;
      const rules = Object.fromEntries(
        fks.map((f) => [f.constraint_name, f.delete_rule]),
      );
      expect(rules["audit_project_id_fkey"]).toBe("CASCADE");
      expect(rules["audit_user_id_fkey"]).toBe("NO ACTION");

      // The action vocabulary reached the DB as an enum.
      const values = await prisma.$queryRaw<Array<{ enumlabel: string }>>`
        SELECT e.enumlabel FROM pg_enum e
        JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'audit_action'
      `;
      expect(values.map((v) => v.enumlabel).sort()).toEqual(
        [
          "project_created",
          "project_deleted",
          "status_changed",
          "artifact_saved",
          "artifact_approved",
          "export_downloaded",
          "build_action_approved",
          "build_action_denied",
        ].sort(),
      );
    }, 30_000);

    it("a STATUS TRANSITION writes a correct audit row (Acceptance §7 #4)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, updateProject } =
        await import("@/lib/projects/repository");
      const { listAudit } = await import("@/lib/projects/audit");

      const user = await prisma.user.create({
        data: { email: `audit-status-${Date.now()}@acme.com` },
      });
      const before = new Date();
      const p = await createProject({ userId: user.id, title: "Audited" });

      await updateProject(user.id, p.id, { status: "prd_ready" });
      await updateProject(user.id, p.id, { status: "decomposed" });
      // A title-only edit is not an auditable action.
      await updateProject(user.id, p.id, { title: "Audited (renamed)" });

      const { entries } = await listAudit(user.id, p.id, { order: "asc" });
      expect(entries.map((e) => e.action)).toEqual([
        "project_created",
        "status_changed",
        "status_changed",
      ]);

      const [created, first, second] = entries;
      // WHO — the actor.
      expect(first!.userId).toBe(user.id);
      // WHAT — from/to, straight off the state machine.
      expect(first!.details).toEqual({ from: "draft", to: "prd_ready" });
      expect(second!.details).toEqual({ from: "prd_ready", to: "decomposed" });
      // WHEN — a server timestamp, not one the caller supplied.
      expect(first!.createdAt.getTime()).toBeGreaterThanOrEqual(
        before.getTime() - 1000,
      );
      expect(second!.createdAt.getTime()).toBeGreaterThanOrEqual(
        first!.createdAt.getTime(),
      );
      expect(created!.details).toEqual({ title: "Audited" });
    }, 60_000);

    it("an ILLEGAL transition writes NO audit row (nothing happened)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, updateProject } =
        await import("@/lib/projects/repository");

      const user = await prisma.user.create({
        data: { email: `audit-illegal-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Illegal" });

      await expect(
        updateProject(user.id, p.id, { status: "complete" }),
      ).rejects.toThrow();

      // Only `project_created` — the refused transition left no trace.
      const rows = await prisma.audit.findMany({ where: { projectId: p.id } });
      expect(rows.map((r) => r.action)).toEqual(["project_created"]);
    }, 60_000);

    it("an ARTIFACT SAVE writes a correct audit row, in the SAME transaction (§7 #4)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject } = await import("@/lib/projects/repository");
      const { saveArtifact } = await import("@/lib/projects/artifacts");

      const user = await prisma.user.create({
        data: { email: `audit-save-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Saves" });

      await saveArtifact(user.id, p.id, { kind: "prd", body: "# PRD v1" });
      await saveArtifact(user.id, p.id, { kind: "prd", body: "# PRD v2" });
      await saveArtifact(user.id, p.id, {
        kind: "feature",
        name: "projects-state",
        body: "# Projects & State",
      });

      const saves = await prisma.audit.findMany({
        where: { projectId: p.id, action: "artifact_saved" },
        orderBy: { createdAt: "asc" },
      });
      expect(saves).toHaveLength(3);
      expect(saves.map((s) => s.details)).toEqual([
        { kind: "prd", name: "prd", version: 1 },
        { kind: "prd", name: "prd", version: 2 },
        { kind: "feature", name: "projects-state", version: 1 },
      ]);
      expect(saves.every((s) => s.userId === user.id)).toBe(true);

      // Every stored version has an audit row and vice versa — they cannot diverge.
      const versions = await prisma.artifact.count({
        where: { projectId: p.id },
      });
      expect(versions).toBe(saves.length);

      // The Markdown body is never copied into the trail (SP-07 / size).
      expect(JSON.stringify(saves)).not.toContain("# PRD v1");
    }, 60_000);

    it("an APPROVAL records actor, action and timestamp (key scenario #4)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject } = await import("@/lib/projects/repository");
      const { saveArtifact } = await import("@/lib/projects/artifacts");
      const { recordAudit, listAudit } = await import("@/lib/projects/audit");

      const user = await prisma.user.create({
        data: { email: `audit-approve-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Approvals" });
      const prd = await saveArtifact(user.id, p.id, {
        kind: "prd",
        body: "# PRD",
      });

      // EXACTLY the one-liner a future approval checkpoint (PRD Chat / Pipeline /
      // Build) will call — this is the seam's primary intended use.
      await recordAudit({
        projectId: p.id,
        userId: user.id,
        action: "artifact_approved",
        details: { kind: prd.kind, name: prd.name, version: prd.version },
      });

      const { entries } = await listAudit(user.id, p.id);
      const approval = entries.find((e) => e.action === "artifact_approved");
      expect(approval).toBeDefined();
      expect(approval!.userId).toBe(user.id); // actor
      expect(approval!.details).toEqual({
        kind: "prd",
        name: "prd",
        version: 1,
      });
      expect(approval!.createdAt).toBeInstanceOf(Date); // timestamp
    }, 60_000);

    it("keeps the trail PER-PROJECT and OWNER-SCOPED (user B gets a 404)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, updateProject } =
        await import("@/lib/projects/repository");
      const { listAudit } = await import("@/lib/projects/audit");
      const { ProjectNotFoundError } = await import("@/lib/projects/errors");

      const stamp = Date.now();
      const userA = await prisma.user.create({
        data: { email: `audit-a-${stamp}@acme.com` },
      });
      const userB = await prisma.user.create({
        data: { email: `audit-b-${stamp}@acme.com` },
      });

      const a1 = await createProject({ userId: userA.id, title: "A one" });
      const a2 = await createProject({ userId: userA.id, title: "A two" });
      await updateProject(userA.id, a1.id, { status: "prd_ready" });

      // Per-project: A's second project's trail does not bleed into the first's.
      const trail1 = await listAudit(userA.id, a1.id);
      expect(trail1.entries).toHaveLength(2); // created + status_changed
      expect(trail1.entries.every((e) => e.projectId === a1.id)).toBe(true);
      const trail2 = await listAudit(userA.id, a2.id);
      expect(trail2.entries).toHaveLength(1); // created only

      // Owner-scoped: B cannot read A's trail — the SAME error a missing project
      // gives, so its existence is not even disclosed (SP-06, Acceptance §7 #2).
      await expect(listAudit(userB.id, a1.id)).rejects.toBeInstanceOf(
        ProjectNotFoundError,
      );
    }, 60_000);

    it("cascades the trail when the PROJECT is deleted, but REFUSES to lose it when a USER is deleted", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject, deleteProject } =
        await import("@/lib/projects/repository");

      const user = await prisma.user.create({
        data: { email: `audit-cascade-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "Doomed" });
      expect(await prisma.audit.count({ where: { projectId: p.id } })).toBe(1);

      // An account deletion must NEVER silently shred an audit trail: the actor FK
      // is ON DELETE NO ACTION, so this is refused while the row exists.
      await expect(
        prisma.user.delete({ where: { id: user.id } }),
      ).rejects.toThrow();

      // Deleting the PROJECT — an explicit, deliberate act — cascades its trail.
      await deleteProject(user.id, p.id);
      expect(await prisma.audit.count({ where: { projectId: p.id } })).toBe(0);

      // ...and only then can the user be removed.
      await prisma.user.delete({ where: { id: user.id } });
    }, 60_000);

    it("refuses to persist a secret in `details` (SP-07)", async () => {
      const { prisma } = await import("@/lib/db");
      const { createProject } = await import("@/lib/projects/repository");
      const { recordAudit } = await import("@/lib/projects/audit");
      const { InvalidAuditError } = await import("@/lib/projects/errors");

      const user = await prisma.user.create({
        data: { email: `audit-sp07-${Date.now()}@acme.com` },
      });
      const p = await createProject({ userId: user.id, title: "SP-07" });

      await expect(
        recordAudit({
          projectId: p.id,
          userId: user.id,
          action: "build_action_approved",
          details: { summary: "deploy", apiKey: "sk-ant-secret" } as never,
        }),
      ).rejects.toBeInstanceOf(InvalidAuditError);

      // Nothing reached the table.
      const rows = await prisma.audit.findMany({ where: { projectId: p.id } });
      expect(rows.map((r) => r.action)).toEqual(["project_created"]);
      expect(JSON.stringify(rows)).not.toContain("sk-ant-secret");
    }, 60_000);
  },
);
