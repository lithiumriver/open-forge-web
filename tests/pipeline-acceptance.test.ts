import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PIPELINE ACCEPTANCE SUITE (feature §7 Acceptance / §6 Testing Strategy) — the
 * decompose key scenarios, framed as v1-release acceptance assertions. Anthropic
 * streaming is MOCKED (no network); Prisma is MOCKED (no DB). The live-DB persistence
 * proofs live in the companion `tests/pipeline-acceptance.integration.test.ts` (gated on
 * RUN_DB_TESTS).
 *
 *   §7 #1 (scenario #1) — an approved PRD decomposes into a product vision + >=1 feature
 *                         doc; the stream is chunked (NF-02), not one blob.
 *   §7 #3 (scenario #3) — the decompose stage must be APPROVED before the pipeline
 *                         advances, and the approval is AUDITED
 *                         (actor/action/timestamp/versions); the entry guard (409 when
 *                         PRD unapproved) and the limit (429) fire BEFORE any Anthropic
 *                         call; a non-owner is refused (404).
 *
 * These drive the REAL route handlers + the REAL approval/guard libs against the mock
 * seams. This file is CI-safe (no DB, no network) and always runs.
 */

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

const db = vi.hoisted(() => ({
  projectFindFirst: vi.fn(),
  projectUpdate: vi.fn(),
  artifactFindFirst: vi.fn(),
  artifactFindMany: vi.fn(),
  artifactCreate: vi.fn(),
  artifactUpdateMany: vi.fn(),
  auditCreate: vi.fn(),
  auditFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  usageAggregate: vi.fn(),
  usageCreate: vi.fn(),
}));
vi.mock("@/lib/db", () => {
  const delegates = {
    project: { findFirst: db.projectFindFirst, update: db.projectUpdate },
    artifact: {
      findFirst: db.artifactFindFirst,
      findMany: db.artifactFindMany,
      create: db.artifactCreate,
      updateMany: db.artifactUpdateMany,
    },
    audit: { create: db.auditCreate, findFirst: db.auditFindFirst },
    user: { findUnique: db.userFindUnique },
    usage: { aggregate: db.usageAggregate, create: db.usageCreate },
  };
  return {
    prisma: {
      ...delegates,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn(delegates),
    },
  };
});

// Mock ONLY the streaming seam — typed errors, usage extraction, prompt caching stay real.
const sdk = vi.hoisted(() => ({ streamMessage: vi.fn() }));
vi.mock("@/lib/anthropic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anthropic")>();
  return { ...actual, streamMessage: sdk.streamMessage };
});

import { POST as decomposeApprove } from "@/app/api/projects/[id]/decompose/approve/route";
import { POST as decomposeGenerate } from "@/app/api/projects/[id]/decompose/generate/route";
import { resetLlmProvider } from "@/lib/llm";
import {
  assertDecomposeApproved,
  DecomposeNotApprovedError,
} from "@/lib/pipeline";

const USER_A = { user: { id: "user-a", email: "a@acme.com", isAdmin: false } };
const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const params = { params: Promise.resolve({ id: PROJECT_ID }) };

const PRD_BODY =
  "# Forge Web\n\n## 1. Overview\n\nA PRD assistant.\n\n---\n\n## 2. Goals\n\n- Ship it.\n";

/** A canonical `forge-decompose-prd`-shaped output: 1 vision + N feature docs. */
const DECOMP_CHUNKS = [
  "<!-- file: docs/product-vision.md -->\n# Product Vision: Forge Web\n\n## 1. Overview\n\nCross-cutting.\n\n---\n\n",
  "<!-- file: docs/features/authentication.md -->\n# Feature: Authentication\n\nSign in.\n\n---\n\n",
  "<!-- file: docs/features/real-time-search.md -->\n# Feature: Real-Time Search\n\nSearch.\n",
];

function projectRow(status = "prd_ready") {
  return {
    id: PROJECT_ID,
    userId: "user-a",
    title: "Forge Web",
    status,
    errorMessage: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

function prdRow(version = 1) {
  return {
    id: `prd-${version}`,
    projectId: PROJECT_ID,
    kind: "prd" as const,
    name: "prd",
    body: PRD_BODY,
    version,
    isCurrent: true,
    createdAt: new Date("2026-01-02T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
  };
}

function artifact(
  kind: "vision" | "feature",
  name: string,
  version = 1,
  body = "x",
) {
  return {
    id: `${kind}-${name}-${version}`,
    projectId: PROJECT_ID,
    kind,
    name,
    body,
    version,
    isCurrent: true,
    createdAt: new Date("2026-01-03T00:00:00Z"),
    updatedAt: new Date("2026-01-03T00:00:00Z"),
  };
}

/** The mocked-DB view of this project's current non-prd artifacts. */
let artifacts: ReturnType<typeof artifact>[] = [];
/** The latest artifact_approved rows, keyed by audit kind (decompose). */
let approvals: Record<string, unknown | null> = {
  decompose: null,
};
/** Whether the PRD is approved (drives assertPrdApproved). */
let prdApproved = true;
/** The status the mock project reports (prd_ready | decomposed | ...). */
let projectStatus = "prd_ready";

function finalMessage(text: string) {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "claude-opus-4-8",
    stop_reason: "end_turn",
    content: [{ type: "text", text }],
    usage: {
      input_tokens: 800,
      output_tokens: 6_000,
      cache_read_input_tokens: 10_000,
      cache_creation_input_tokens: 0,
    },
  };
}

function mockStream(chunks: string[]) {
  return {
    abort: vi.fn(),
    finalMessage: vi.fn(async () => finalMessage(chunks.join(""))),
    async *[Symbol.asyncIterator]() {
      for (const text of chunks) {
        yield {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        };
      }
    },
  };
}

function post(path: string): NextRequest {
  return new NextRequest(`http://localhost${path}`, { method: "POST" });
}

async function readChunks(res: Response): Promise<string[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(decoder.decode(value));
  }
  return chunks;
}

const sseEvents = (chunks: string[]) =>
  chunks
    .join("")
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const [event, data] = frame.split("\n");
      return {
        event: event.replace("event: ", ""),
        data: JSON.parse(data.replace("data: ", "")) as Record<string, unknown>,
      };
    });

/** The (kind,name,version) triples the code under test wrote, in order. */
function created(): Array<{ kind: string; name: string; version: number }> {
  return db.artifactCreate.mock.calls.map((c) => ({
    kind: c[0].data.kind,
    name: c[0].data.name,
    version: c[0].data.version,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
  // `lib/pipeline/generate.ts` now goes through `lib/llm`'s provider-neutral facade;
  // select the real anthropic adapter so it drives the SAME mocked `@/lib/anthropic`
  // stream (above) rather than the raw factory (which throws when `LLM_PROVIDER` is
  // unset).
  process.env.LLM_PROVIDER = "anthropic";
  resetLlmProvider();
  authMock.mockResolvedValue(USER_A);
  artifacts = [];
  approvals = { decompose: null };
  prdApproved = true;
  projectStatus = "prd_ready";

  db.projectFindFirst.mockImplementation(async () => projectRow(projectStatus));
  db.projectUpdate.mockImplementation(async ({ data }) => ({
    ...projectRow(projectStatus),
    ...data,
  }));

  db.artifactFindFirst.mockImplementation(async ({ where, orderBy }) => {
    if (where.kind === "prd") {
      return prdRow();
    }
    if (where.kind === "vision") {
      const vision = artifacts.find(
        (a) => a.kind === "vision" && (!where.isCurrent || a.isCurrent),
      );
      if (where.isCurrent) {
        return vision ?? null;
      }
      return vision ? { version: vision.version } : null;
    }
    // saveArtifact head lookup by (kind,name).
    if (orderBy && where.name) {
      const head = artifacts.find(
        (a) => a.kind === where.kind && a.name === where.name,
      );
      return head ? { version: head.version } : null;
    }
    return null;
  });
  db.artifactFindMany.mockImplementation(async () =>
    artifacts.filter((a) => a.isCurrent),
  );
  db.artifactUpdateMany.mockResolvedValue({ count: 0 });
  db.artifactCreate.mockImplementation(async ({ data }) => ({
    id: `${data.kind}-${data.name}-${data.version}`,
    isCurrent: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...data,
  }));

  db.auditCreate.mockImplementation(async ({ data }) => ({
    id: "audit-1",
    createdAt: new Date("2026-02-01T12:00:00Z"),
    details: null,
    ...data,
  }));
  db.auditFindFirst.mockImplementation(async ({ where }) => {
    const kind = where?.details?.equals;
    if (kind === "prd") {
      return prdApproved
        ? {
            id: "audit-prd",
            userId: "user-a",
            createdAt: new Date("2026-01-05T00:00:00Z"),
            details: { kind: "prd", name: "prd", version: 1 },
          }
        : null;
    }
    if (kind === "decompose") {
      return approvals[kind] ?? null;
    }
    return null;
  });

  db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: null });
  db.usageAggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: {} });
  db.usageCreate.mockImplementation(async ({ data }) => ({
    id: "usage-1",
    ...data,
  }));
});

// ---------------------------------------------------------------------------
// ACCEPTANCE #1 / scenario #1 — decompose an approved PRD -> vision + >=1 feature.
// ---------------------------------------------------------------------------
describe("ACCEPTANCE §7 #1 — approved PRD decomposes into a product vision + >=1 feature doc", () => {
  it("streams a CHUNKED decomposition (NF-02) and persists exactly one vision + one feature per doc", async () => {
    sdk.streamMessage.mockReturnValue(mockStream(DECOMP_CHUNKS));

    const res = await decomposeGenerate(
      post(`/api/projects/${PROJECT_ID}/decompose/generate`),
      params,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );

    const chunks = await readChunks(res);
    // ACCEPTANCE: the stream is chunked, not one blob.
    expect(chunks.length).toBeGreaterThan(1);

    const events = sseEvents(chunks);
    expect(events.filter((e) => e.event === "delta").length).toBeGreaterThan(1);
    const done = events.at(-1)!;
    expect(done.event).toBe("done");

    // ACCEPTANCE: exactly one vision + >=1 feature, at their current (v1) versions,
    // with the right slugs.
    expect((done.data.vision as { version: number }).version).toBe(1);
    const features = done.data.features as Array<{ slug: string }>;
    expect(features.length).toBeGreaterThanOrEqual(1);
    expect(features.map((f) => f.slug)).toEqual([
      "authentication",
      "real-time-search",
    ]);
    expect(created()).toEqual([
      { kind: "vision", name: "product-vision", version: 1 },
      { kind: "feature", name: "authentication", version: 1 },
      { kind: "feature", name: "real-time-search", version: 1 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// ACCEPTANCE #3 / scenario #3 — the decompose stage approved before advancing, audited.
// ---------------------------------------------------------------------------
describe("ACCEPTANCE §7 #3 — the decompose stage must be approved before advancing, and the approval is audited", () => {
  it("the OPTIONAL guard blocks progression while the decomposition is generated-but-unapproved", async () => {
    // A decomposition exists but is unapproved -> the decompose guard blocks.
    artifacts = [
      artifact("vision", "product-vision", 1),
      artifact("feature", "authentication", 1),
    ];
    await expect(
      assertDecomposeApproved("user-a", PROJECT_ID),
    ).rejects.toBeInstanceOf(DecomposeNotApprovedError);
  });

  it("decompose/approve AUDITS (actor/action/timestamp/versions) AND transitions prd_ready -> decomposed transactionally", async () => {
    artifacts = [
      artifact("vision", "product-vision", 1),
      artifact("feature", "authentication", 1),
      artifact("feature", "real-time-search", 1),
    ];

    const res = await decomposeApprove(
      post(`/api/projects/${PROJECT_ID}/decompose/approve`),
      params,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { project: { status: string } };
    expect(body.project.status).toBe("decomposed");

    expect(db.projectUpdate.mock.calls[0][0].data).toMatchObject({
      status: "decomposed",
    });
    const audits = db.auditCreate.mock.calls.map((c) => c[0].data);
    // ACCEPTANCE: both the status change and the approval, in one transaction.
    expect(audits.map((a) => a.action)).toEqual([
      "status_changed",
      "artifact_approved",
    ]);
    expect(audits[0].details).toEqual({ from: "prd_ready", to: "decomposed" });
    expect(audits[1]).toMatchObject({
      userId: "user-a",
      action: "artifact_approved",
    });
    expect(audits[1].details).toMatchObject({
      kind: "decompose",
      vision: { name: "product-vision", version: 1 },
    });
    expect(audits[1].details.features).toHaveLength(2);
  });

  it("ENTRY GUARD: decompose generation is refused 409 PRD_NOT_APPROVED before any Anthropic call", async () => {
    prdApproved = false;
    projectStatus = "draft";

    const res = await decomposeGenerate(
      post(`/api/projects/${PROJECT_ID}/decompose/generate`),
      params,
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "PRD_NOT_APPROVED",
    );
    expect(sdk.streamMessage).not.toHaveBeenCalled();
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });

  it("LIMIT: decompose HARD-BLOCKS an over-limit user with 429 before any Anthropic call", async () => {
    db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: 1_000 });
    db.usageAggregate.mockResolvedValue({
      _count: { _all: 3 },
      _sum: { totalTokens: 1_200 },
    });

    const res = await decomposeGenerate(
      post(`/api/projects/${PROJECT_ID}/decompose/generate`),
      params,
    );
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "USAGE_LIMIT_EXCEEDED",
    );
    expect(sdk.streamMessage).not.toHaveBeenCalled();
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });

  it("a NON-OWNER cannot approve the decompose stage (404, nothing written)", async () => {
    db.projectFindFirst.mockResolvedValue(null);

    const res = await decomposeApprove(
      post(`/api/projects/${PROJECT_ID}/decompose/approve`),
      params,
    );
    expect(res.status).toBe(404);
    expect(db.projectUpdate).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();
  });
});
