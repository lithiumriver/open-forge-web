import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * LIVE end-to-end harness (real model + real Postgres). This is NOT part of CI and
 * NOT mocked — it exists to answer the one thing every other suite mocks away:
 *
 *   Does the REAL Claude model's output survive our parsers and persistence,
 *   across the full v1 flow: idea -> PRD -> decompose?
 *
 * It drives the exact server-side code the route handlers use (loaders + the real
 * `streamXGeneration` streams + the approval gates), skipping ONLY the HTTP/auth
 * layer (it seeds a user directly instead of Google SSO). Every model call, parser,
 * and DB write is the production path.
 *
 * Gating (opt-in; spends real tokens on your ANTHROPIC_API_KEY):
 *   - RUN_LIVE_E2E unset -> skipped.
 *   - RUN_LIVE_E2E=1     -> requires ANTHROPIC_API_KEY in env and Docker (ephemeral
 *                           postgres:17). DATABASE_URL is set by this harness.
 */

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const enabled = process.env.RUN_LIVE_E2E === "1";

const CONTAINER = "forge-live-e2e-pgtest";
const HOST_PORT = 55499;

/** A small, self-contained idea — bounds output size (and token cost). */
const IDEA =
  "A command-line tool that renames photo files based on their EXIF capture " +
  "date (e.g. 2026-07-24_143005.jpg). For a single developer, runs offline, " +
  "Node.js, no cloud. Handles JPEG and HEIC; skips files without EXIF.";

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
    /* no prior container */
  }
  sh("docker", [
    "run",
    "--rm",
    "-d",
    "--name",
    CONTAINER,
    "-e",
    "POSTGRES_PASSWORD=live",
    "-e",
    "POSTGRES_DB=forge_live",
    "-p",
    `${HOST_PORT}:5432`,
    "postgres:17",
  ]);
  for (let i = 0; i < 30; i += 1) {
    try {
      execFileSync(
        "docker",
        ["exec", CONTAINER, "pg_isready", "-U", "postgres"],
        {
          stdio: "ignore",
        },
      );
      return `postgresql://postgres:live@localhost:${HOST_PORT}/forge_live`;
    } catch {
      execFileSync("bash", ["-c", "sleep 1"]);
    }
  }
  throw new Error("ephemeral Postgres did not become ready in time");
}

function stopDockerPostgres(): void {
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    /* already gone */
  }
}

/** Drain an SSE ReadableStream to completion so its `persist` step runs. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += dec.decode(value, { stream: true });
  }
  // Surface a server-side error frame instead of silently "succeeding".
  if (/event:\s*error/.test(out)) {
    const m = out.match(/event:\s*error[\s\S]*?data:\s*(.*)/);
    throw new Error(
      `stream emitted an error frame: ${m?.[1] ?? out.slice(-300)}`,
    );
  }
  return out;
}

describe.skipIf(!enabled)("LIVE end-to-end (real model + real DB)", () => {
  beforeAll(() => {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error(
        "RUN_LIVE_E2E=1 but ANTHROPIC_API_KEY is not set. Put it in a gitignored .env " +
          "and run: set -a; . ./.env; set +a; RUN_LIVE_E2E=1 npx vitest run tests/e2e-live.integration.test.ts",
      );
    }
    const url = startDockerPostgres();
    process.env.DATABASE_URL = url;
    sh("npx", ["prisma", "migrate", "deploy"], { DATABASE_URL: url });
  }, 120_000);

  afterAll(async () => {
    try {
      const { prisma } = await import("@/lib/db");
      await prisma.$disconnect();
    } catch {
      /* never imported */
    }
    stopDockerPostgres();
  }, 30_000);

  it("idea -> PRD -> decompose, all through the real model", async () => {
    const { prisma } = await import("@/lib/db");
    const { createProject } = await import("@/lib/projects/repository");
    const { startUserTurn } = await import("@/lib/chat/messages");
    const { getCurrentArtifact } = await import("@/lib/projects/artifacts");
    const { parseSections, sectionNumbers } =
      await import("@/lib/prd/sections");
    const { loadPrdConversation, streamPrdGeneration } =
      await import("@/lib/prd");
    const { approvePrd } = await import("@/lib/prd/approval");
    const { loadApprovedPrdBody, streamDecompositionGeneration } =
      await import("@/lib/pipeline");
    const { approveDecomposition, getDecomposition } =
      await import("@/lib/pipeline/approval");

    // --- Seed: an unlimited user + a draft project + the idea turn -----------
    const user = await prisma.user.create({
      data: {
        email: `live-${Date.now()}@example.com`,
        monthlyTokenLimit: null,
      },
    });
    const project = await createProject({
      userId: user.id,
      title: "EXIF photo renamer",
    });
    await startUserTurn({
      userId: user.id,
      projectId: project.id,
      content: IDEA,
    });

    const report: Record<string, unknown> = { idea: IDEA };

    // --- Stage 1: PRD (real model) ------------------------------------------
    const history = await loadPrdConversation(user.id, project.id);
    await drain(streamPrdGeneration({ user, projectId: project.id, history }));

    const prd = await getCurrentArtifact(user.id, project.id, "prd");
    expect(prd, "PRD artifact should be persisted").toBeTruthy();
    expect(prd!.body.trim().length).toBeGreaterThan(0);
    const secNums = sectionNumbers(prd!.body);
    report.prd = {
      chars: prd!.body.length,
      sectionsParsed: parseSections(prd!.body).length,
      sectionNumbers: secNums,
      has21: secNums.length === 21,
    };
    await approvePrd(user.id, project.id);

    // --- Stage 2: Decompose (real model) ------------------------------------
    const prdBody = await loadApprovedPrdBody(user.id, project.id);
    await drain(
      streamDecompositionGeneration({
        user,
        projectId: project.id,
        prd: prdBody,
      }),
    );

    const decomp = await getDecomposition(user.id, project.id);
    expect(decomp.vision, "vision artifact should be persisted").toBeTruthy();
    expect(decomp.features.length, "at least one feature doc").toBeGreaterThan(
      0,
    );
    report.decompose = {
      visionChars: decomp.vision?.body.length ?? 0,
      featureCount: decomp.features.length,
      featureNames: decomp.features.map((f) => f.name),
    };
    await approveDecomposition(user.id, project.id);

    // --- Fidelity report (the point of this run) ----------------------------
    const usage = await prisma.usage.aggregate({
      where: { userId: user.id },
      _sum: { inputTokens: true, outputTokens: true },
    });
    report.tokenUsage = usage._sum;

    // vitest v4 swallows console.log — persist the report + raw bodies so they
    // survive DB teardown and console interception. Path from env (set by the runner).
    const outDir = process.env.LIVE_E2E_OUT ?? "/tmp";
    writeFileSync(
      `${outDir}/live-report.json`,
      JSON.stringify(report, null, 2),
    );
    writeFileSync(`${outDir}/live-prd.md`, prd!.body);
    if (decomp.vision)
      writeFileSync(`${outDir}/live-vision.md`, decomp.vision.body);
  }, 600_000);
});
