import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * PRD Chat — FORMAL ACCEPTANCE SUITE (live DB): the §6/§7 scenarios proven against a
 * real Postgres, so PERSISTENCE is genuine (not a mock's memory).
 *
 *   #1  clarifying loop → complete 21-section PRD: turns persist in order; a generated
 *       PRD is saved as a `prd` artifact whose parser enumerates all 21 sections.
 *   #2  edits persist across reload: an edit is version N+1; a fresh read returns it;
 *       the prior version is still retrievable (append-only).
 *   #3  section regenerate: one section changes, the rest come back byte-identical.
 *   #4  the pipeline is LOCKED until approval; approval writes an `artifact_approved`
 *       audit row in the SAME transaction as draft→prd_ready; version-strict re-lock.
 *   #5  a dropped stream's partial never reaches the model and is pruned by the next
 *       turn — the thread stays consistent.
 *
 * HONESTY NOTE: the model output is supplied by the test (the generation seam is not
 * exercised here), so #1's "21 sections" proves the PARSER + PERSISTENCE contract, not
 * the live model's fidelity.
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

const CONTAINER = "forge-prd-acceptance-pgtest";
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
    "POSTGRES_PASSWORD=acctest",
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
  return `postgresql://postgres:acctest@localhost:${HOST_PORT}/forge_test`;
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    // already gone.
  }
}

/** The 21 canonical top-level sections of the Forge PRD format. */
const TITLES = [
  "Overview",
  "Version History",
  "Goals and Non-Goals",
  "User Stories / Personas",
  "Research Findings",
  "Concept",
  "Technical Architecture",
  "Functional Requirements",
  "Non-Functional Requirements",
  "Security and Privacy",
  "Accessibility",
  "User Interface / Interaction Design",
  "System States / Lifecycle",
  "Implementation Phases",
  "Testing Strategy",
  "Analytics / Success Metrics",
  "Acceptance Criteria",
  "Dependencies and Risks",
  "Future Considerations",
  "Open Questions",
  "Glossary",
];

/** A COMPLETE 21-section PRD with a `### 3.1` sub-heading and a fenced `## 1.` trap. */
function canonicalPrdSection(n: number): string {
  const title = TITLES[n - 1];
  let body = `Body of section ${n}.`;
  if (n === 3) {
    body += "\n\n### 3.1 Goals\n\n- Ship v1\n\n### 3.2 Non-Goals\n\n- Not this";
  }
  if (n === 7) {
    body += "\n\n```md\n## 1. Not a section\n```";
  }
  return `## ${n}. ${title}\n\n${body}\n`;
}

const CANONICAL_PRD =
  "# Forge Web\n\n" +
  Array.from({ length: 21 }, (_, i) => canonicalPrdSection(i + 1)).join(
    "\n---\n\n",
  );

describe.skipIf(!enabled)("PRD Chat — acceptance §6/§7 (live DB)", () => {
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
    // Applies every prior migration in order (users → usage → projects → messages).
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

  /** What a completed generation/edit persists (the stream's `persist` step). */
  async function savePrd(userId: string, projectId: string, body: string) {
    const { saveArtifact } = await import("@/lib/projects/artifacts");
    return saveArtifact(userId, projectId, {
      kind: "prd",
      name: "prd",
      body,
    });
  }

  it("#1 clarifying loop → the thread persists in order AND a generated 21-section PRD is stored as the current `prd`", async () => {
    const { completeAssistantTurn, listTurns, startUserTurn } =
      await import("@/lib/chat/messages");
    const { getCurrentArtifact } = await import("@/lib/projects/artifacts");
    const { parseSections, sectionNumbers } =
      await import("@/lib/prd/sections");
    const { user, project } = await seedProject("acc-clarify");

    // The clarifying loop: user idea → assistant question → user answer.
    await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "Build a PRD assistant",
    });
    await completeAssistantTurn(project.id, "Who is it for?");
    await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "Product leads",
    });

    const turns = await listTurns(user.id, project.id);
    expect(turns.map((t) => [t.role, t.content])).toEqual([
      ["user", "Build a PRD assistant"],
      ["assistant", "Who is it for?"],
      ["user", "Product leads"],
    ]);

    // Generation persists the PRD; a fresh read enumerates all 21 sections.
    const v1 = await savePrd(user.id, project.id, CANONICAL_PRD);
    expect(v1.version).toBe(1);
    const stored = await getCurrentArtifact(user.id, project.id, "prd");
    expect(sectionNumbers(stored!.body)).toEqual(
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
    expect(parseSections(stored!.body)).toHaveLength(21);
  }, 30_000);

  it("#2 an edit saves as a NEW version; a fresh read returns the edit; the prior version is still retrievable", async () => {
    const { getArtifactHistory, getArtifactVersion, getCurrentArtifact } =
      await import("@/lib/projects/artifacts");
    const { user, project } = await seedProject("acc-edit");

    await savePrd(user.id, project.id, CANONICAL_PRD);
    const edited = CANONICAL_PRD.replace(
      "Body of section 1.",
      "My hand-edited overview.",
    );
    const v2 = await savePrd(user.id, project.id, edited);
    expect(v2.version).toBe(2);

    // Reload returns the edit.
    const current = await getCurrentArtifact(user.id, project.id, "prd");
    expect(current?.version).toBe(2);
    expect(current?.body).toContain("My hand-edited overview.");

    // The prior version is retained byte-for-byte (append-only).
    const v1 = await getArtifactVersion(user.id, project.id, "prd", 1);
    expect(v1?.body).toBe(CANONICAL_PRD);
    expect(
      (await getArtifactHistory(user.id, project.id, "prd")).map(
        (a) => a.version,
      ),
    ).toEqual([2, 1]);
  }, 30_000);

  it("#3 regenerating ONE section persists a document whose OTHER 20 sections are byte-identical out of Postgres", async () => {
    const { getCurrentArtifact } = await import("@/lib/projects/artifacts");
    const { findSection, spliceSection } = await import("@/lib/prd/sections");
    const { user, project } = await seedProject("acc-splice");

    await savePrd(user.id, project.id, CANONICAL_PRD);
    const spliced = spliceSection(
      CANONICAL_PRD,
      1,
      "## 1. Overview\n\nA much sharper overview.",
    );
    await savePrd(user.id, project.id, spliced);

    const body = (await getCurrentArtifact(user.id, project.id, "prd"))!.body;
    expect(findSection(body, 1)!.text).toContain("A much sharper overview.");
    for (let n = 2; n <= 21; n += 1) {
      expect(findSection(body, n)!.text).toBe(
        findSection(CANONICAL_PRD, n)!.text,
      );
    }
    // The fenced `## 1.` in §7 survived the Postgres round-trip.
    expect(body).toContain("## 1. Not a section");
  }, 30_000);

  it("#4 the pipeline is LOCKED until approval; approval audits + transitions; version-strict re-lock; non-owner 404", async () => {
    const { prisma } = await import("@/lib/db");
    const { approvePrd, assertPrdApproved } =
      await import("@/lib/prd/approval");
    const { PrdNotApprovedError } = await import("@/lib/prd/errors");
    const { ProjectNotFoundError } = await import("@/lib/projects/errors");
    const { user, project } = await seedProject("acc-gate");
    const { user: intruder } = await seedProject("acc-intruder");

    // No PRD → locked.
    await expect(assertPrdApproved(user.id, project.id)).rejects.toBeInstanceOf(
      PrdNotApprovedError,
    );

    // A PRD, unapproved → still locked.
    await savePrd(user.id, project.id, CANONICAL_PRD);
    await expect(assertPrdApproved(user.id, project.id)).rejects.toBeInstanceOf(
      PrdNotApprovedError,
    );

    // Approval: draft → prd_ready, and BOTH audit rows in one transaction.
    const before = new Date();
    const result = await approvePrd(user.id, project.id);
    expect(result.project.status).toBe("prd_ready");
    expect(
      (await prisma.project.findUnique({ where: { id: project.id } }))?.status,
    ).toBe("prd_ready");

    const approval = await prisma.audit.findFirst({
      where: { projectId: project.id, action: "artifact_approved" },
    });
    expect(approval!.userId).toBe(user.id); // the ACTOR
    expect(approval!.details).toEqual({ kind: "prd", name: "prd", version: 1 });
    expect(approval!.createdAt.getTime()).toBeGreaterThanOrEqual(
      before.getTime() - 1_000,
    );
    const statusChange = await prisma.audit.findFirst({
      where: { projectId: project.id, action: "status_changed" },
    });
    expect(statusChange?.details).toEqual({ from: "draft", to: "prd_ready" });

    // Unlocked at the approved version.
    expect(await assertPrdApproved(user.id, project.id)).toMatchObject({
      approved: true,
      approvedVersion: 1,
      currentVersion: 1,
    });

    // Version-strict RE-LOCK: an edit after approval locks the pipeline again.
    await savePrd(user.id, project.id, `${CANONICAL_PRD}\n\nEdited.\n`);
    await expect(assertPrdApproved(user.id, project.id)).rejects.toBeInstanceOf(
      PrdNotApprovedError,
    );
    // Re-approving unlocks it at the new version.
    await approvePrd(user.id, project.id);
    expect(await assertPrdApproved(user.id, project.id)).toMatchObject({
      approved: true,
      approvedVersion: 2,
    });

    // A NON-OWNER can neither approve nor pass the guard, and leaves nothing behind.
    await expect(approvePrd(intruder.id, project.id)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(
      assertPrdApproved(intruder.id, project.id),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
  }, 30_000);

  it("#5 a dropped stream's partial never reaches the model and is pruned by the next turn", async () => {
    const {
      listTurns,
      recordPartialAssistantTurn,
      startUserTurn,
      toMessageParams,
    } = await import("@/lib/chat/messages");
    const { user, project } = await seedProject("acc-recovery");

    await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: "an idea",
    });
    // The stream dropped mid-flight, leaving an INCOMPLETE partial.
    const partial = await recordPartialAssistantTurn(project.id, "Half an ans");
    expect(partial?.complete).toBe(false);
    expect(await listTurns(user.id, project.id)).toHaveLength(2);

    // The next turn prunes the partial; the model never sees it.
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
    expect(after).toHaveLength(2);
    expect(after.every((t) => t.complete)).toBe(true);
  }, 30_000);
});
