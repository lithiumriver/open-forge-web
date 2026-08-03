import Anthropic from "@anthropic-ai/sdk";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Pipeline Phase 1 — Decompose (PIPE-FR-01, NF-02, NF-05).
 *
 * The Anthropic STREAM is mocked (no network) and Prisma is mocked (no DB). Covered:
 *   - decomposition STREAMS (chunked SSE, not one blob) and persists a `vision` version
 *     + one `feature` version per feature + meters usage on completion;
 *   - THE ENTRY GUARD: refuses (409 PRD_NOT_APPROVED) when the PRD is not approved, and
 *     proceeds once it is — before any Anthropic call;
 *   - an over-limit user is HARD-BLOCKED (429) before any Anthropic call;
 *   - an ABORTED generation persists NO artifacts;
 *   - approval writes `artifact_approved` (actor/action/timestamp/versions) AND
 *     transitions prd_ready -> decomposed, in one transaction;
 *   - a non-owner gets 404 and never reaches the model;
 *   - GET returns the vision + features + approval state.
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

// Mock ONLY the streaming seam — typed error handling, usage extraction and the
// prompt-cache config stay real.
const sdk = vi.hoisted(() => ({ streamMessage: vi.fn() }));
vi.mock("@/lib/anthropic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anthropic")>();
  return { ...actual, streamMessage: sdk.streamMessage };
});

import { GET as decomposeGet } from "@/app/api/projects/[id]/decompose/route";
import { POST as approveRoute } from "@/app/api/projects/[id]/decompose/approve/route";
import { POST as generateRoute } from "@/app/api/projects/[id]/decompose/generate/route";
import { loadForgeSkill } from "@/lib/forge";
import { resetLlmProvider } from "@/lib/llm";

const USER_A = { user: { id: "user-a", email: "a@acme.com", isAdmin: false } };
const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const params = { params: Promise.resolve({ id: PROJECT_ID }) };

const PRD_BODY =
  "# Forge Web\n\n## 1. Overview\n\nA PRD assistant.\n\n---\n\n## 2. Goals\n\n- Ship it.\n";

/** A canonical decomposition the mocked model streams back. */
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

/** The mocked-DB view of this project's current decomposition artifacts. */
let decompArtifacts: ReturnType<typeof artifact>[] = [];
/** The latest `artifact_approved` (kind decompose) audit row, as the DB sees it. */
let latestApproval: {
  id: string;
  userId: string;
  createdAt: Date;
  details: unknown;
} | null = null;
/** Whether the PRD is approved (drives assertPrdApproved via the audit + status). */
let prdApproved = true;

function finalMessage(text: string) {
  return {
    id: "msg_decomp",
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

function mockStream(chunks: string[], opts: { gate?: Promise<void> } = {}) {
  const abort = vi.fn();
  return {
    abort,
    finalMessage: vi.fn(async () => finalMessage(chunks.join(""))),
    async *[Symbol.asyncIterator]() {
      for (const [i, text] of chunks.entries()) {
        if (i === 1 && opts.gate) {
          await opts.gate;
        }
        yield {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        };
      }
    },
  };
}

function post(path: string, init: { signal?: AbortSignal } = {}): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    ...(init.signal ? { signal: init.signal } : {}),
  });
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

/** The (kind,name) pairs the code under test wrote, in order. */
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
  // select the real anthropic adapter so it drives the SAME mocked
  // `@/lib/anthropic` stream (above) rather than the raw factory (which throws
  // when `LLM_PROVIDER` is unset).
  process.env.LLM_PROVIDER = "anthropic";
  resetLlmProvider();
  authMock.mockResolvedValue(USER_A);
  decompArtifacts = [];
  latestApproval = null;
  prdApproved = true;

  db.projectFindFirst.mockImplementation(async () => projectRow());
  db.projectUpdate.mockImplementation(async ({ data }) => ({
    ...projectRow(),
    ...data,
  }));

  // findFirst serves: the PRD (kind prd), the vision (kind vision), and saveArtifact's
  // head lookup (orderBy version desc, no isCurrent predicate).
  db.artifactFindFirst.mockImplementation(async ({ where, orderBy }) => {
    if (where.kind === "prd") {
      return prdRow();
    }
    if (where.kind === "vision") {
      const vision = decompArtifacts.find(
        (a) => a.kind === "vision" && (!where.isCurrent || a.isCurrent),
      );
      if (where.isCurrent) {
        return vision ?? null;
      }
      return vision ? { version: vision.version } : null;
    }
    // saveArtifact head lookup for a feature by (kind,name).
    if (orderBy && where.name) {
      const head = decompArtifacts.find(
        (a) => a.kind === where.kind && a.name === where.name,
      );
      return head ? { version: head.version } : null;
    }
    return null;
  });
  db.artifactFindMany.mockImplementation(async () =>
    decompArtifacts.filter((a) => a.isCurrent),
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
  // The PRD approval gate reads the latest artifact_approved for kind prd; the decompose
  // gate reads it for kind decompose. Serve both by the queried kind.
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
      return latestApproval;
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

describe("POST /api/projects/:id/decompose/generate (PIPE-FR-01, NF-02)", () => {
  it("STREAMS the decomposition and persists vision + one feature per doc + meters on completion", async () => {
    sdk.streamMessage.mockReturnValue(mockStream(DECOMP_CHUNKS));

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/decompose/generate`),
      params,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );

    const chunks = await readChunks(res);
    // NF-02: separate frames as produced, not one blob.
    expect(chunks.length).toBeGreaterThan(1);

    const events = sseEvents(chunks);
    expect(events.filter((e) => e.event === "delta")).toHaveLength(3);
    const done = events.at(-1)!;
    expect(done.event).toBe("done");
    expect((done.data.vision as { version: number }).version).toBe(1);
    expect(done.data.features).toHaveLength(2);
    expect(
      (done.data.features as Array<{ slug: string }>).map((f) => f.slug),
    ).toEqual(["authentication", "real-time-search"]);

    // Prompt: the verbatim decompose skill, prompt-cached, + the approved PRD body.
    const req = sdk.streamMessage.mock.calls[0][0];
    expect(req.system).toBe(loadForgeSkill("forge-decompose-prd"));
    expect(req.cacheSystemPrompt).toBe(true);
    expect(req.messages[0].content).toContain(PRD_BODY);

    // THREE artifact versions written (vision + 2 features), and only at the END.
    expect(created()).toEqual([
      { kind: "vision", name: "product-vision", version: 1 },
      { kind: "feature", name: "authentication", version: 1 },
      { kind: "feature", name: "real-time-search", version: 1 },
    ]);

    // Metered to the acting user from the final message's own usage.
    expect(db.usageCreate).toHaveBeenCalledTimes(1);
    expect(db.usageCreate.mock.calls[0][0].data).toMatchObject({
      userId: "user-a",
      kind: "decompose_generate",
      model: "claude-opus-4-8",
      totalTokens: 16_800,
    });
  });

  it("THE ENTRY GUARD refuses with 409 when the PRD is not approved, before any Anthropic call", async () => {
    prdApproved = false;
    db.projectFindFirst.mockImplementation(async () => projectRow("draft"));

    const res = await generateRoute(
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

  it("HARD-BLOCKS an over-limit user with 429 BEFORE any Anthropic call", async () => {
    db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: 1_000 });
    db.usageAggregate.mockResolvedValue({
      _count: { _all: 3 },
      _sum: { totalTokens: 1_200 },
    });

    const res = await generateRoute(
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

  it("404s a project owned by someone else and never calls Anthropic", async () => {
    db.projectFindFirst.mockResolvedValue(null);

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/decompose/generate`),
      params,
    );

    expect(res.status).toBe(404);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
  });

  it("an ABORTED generation persists NO artifacts and meters nothing", async () => {
    let failStream!: (err: unknown) => void;
    const gate = new Promise<void>((_, reject) => {
      failStream = reject;
    });
    const stream = mockStream(DECOMP_CHUNKS, { gate });
    stream.abort.mockImplementation(() =>
      failStream(new Error("Request was aborted.")),
    );
    sdk.streamMessage.mockReturnValue(stream);

    const ctrl = new AbortController();
    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/decompose/generate`, {
        signal: ctrl.signal,
      }),
      params,
    );

    const reader = res.body!.getReader();
    await reader.read();
    ctrl.abort();
    await reader.read().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));

    expect(stream.abort).toHaveBeenCalled();
    expect(db.artifactCreate).not.toHaveBeenCalled();
    expect(db.usageCreate).not.toHaveBeenCalled();
  });

  it("surfaces an unparseable generation as an `error` frame and persists nothing", async () => {
    sdk.streamMessage.mockReturnValue(
      mockStream(["just prose, no document headings at all"]),
    );

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/decompose/generate`),
      params,
    );

    const events = sseEvents(await readChunks(res));
    expect(events.at(-1)!.event).toBe("error");
    // Metered (tokens were spent) but NO artifacts persisted (parse failed pre-write).
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });

  it("surfaces an Anthropic 429 as a typed `error` frame and persists nothing (NF-05)", async () => {
    sdk.streamMessage.mockImplementation(() => {
      throw new Anthropic.RateLimitError(
        429,
        {
          type: "error",
          error: { type: "rate_limit_error", message: "slow down" },
        },
        "Rate limited",
        new Headers({ "retry-after": "12" }),
      );
    });

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/decompose/generate`),
      params,
    );

    expect(res.status).toBe(200);
    const events = sseEvents(await readChunks(res));
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("error");
    expect(events[0].data).toMatchObject({ code: "rate_limit", status: 429 });
    expect(db.artifactCreate).not.toHaveBeenCalled();
    expect(db.usageCreate).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/:id/decompose/approve — THE CHECKPOINT (PIPE-FR-01 / AP-01)", () => {
  beforeEach(() => {
    decompArtifacts = [
      artifact("vision", "product-vision", 1),
      artifact("feature", "authentication", 1),
      artifact("feature", "real-time-search", 1),
    ];
  });

  it("audits the approval (actor/action/timestamp/versions) AND transitions prd_ready -> decomposed", async () => {
    const res = await approveRoute(
      post(`/api/projects/${PROJECT_ID}/decompose/approve`),
      params,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      project: { status: string };
      approval: {
        approved: boolean;
        approvedBy: string;
        visionVersion: number;
      };
    };
    expect(body.project.status).toBe("decomposed");
    expect(body.approval).toMatchObject({
      approved: true,
      approvedBy: "user-a",
      visionVersion: 1,
    });

    // The state machine advanced...
    expect(db.projectUpdate).toHaveBeenCalledTimes(1);
    expect(db.projectUpdate.mock.calls[0][0].data).toMatchObject({
      status: "decomposed",
    });

    // ...and BOTH audit rows were written in the same transaction.
    const audits = db.auditCreate.mock.calls.map((c) => c[0].data);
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

  it("404s when there is no decomposition to approve — and writes nothing", async () => {
    decompArtifacts = [];

    const res = await approveRoute(
      post(`/api/projects/${PROJECT_ID}/decompose/approve`),
      params,
    );

    expect(res.status).toBe(404);
    expect(db.projectUpdate).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();
  });

  it("a NON-OWNER cannot approve (404, nothing written)", async () => {
    db.projectFindFirst.mockResolvedValue(null);

    const res = await approveRoute(
      post(`/api/projects/${PROJECT_ID}/decompose/approve`),
      params,
    );

    expect(res.status).toBe(404);
    expect(db.projectUpdate).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();
  });
});

describe("GET /api/projects/:id/decompose — the read side", () => {
  it("returns the current vision + features + approval state", async () => {
    decompArtifacts = [
      artifact("vision", "product-vision", 2, "# Product Vision: X"),
      artifact("feature", "authentication", 1, "# Feature: Authentication"),
    ];

    const res = await decomposeGet(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/decompose`),
      params,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      vision: { version: number } | null;
      features: Array<{ name: string }>;
      approval: { approved: boolean; visionVersion: number };
    };
    expect(body.vision?.version).toBe(2);
    expect(body.features.map((f) => f.name)).toEqual(["authentication"]);
    // Generated but not yet approved.
    expect(body.approval).toMatchObject({ approved: false, visionVersion: 2 });
  });

  it("reports approved=true once the CURRENT decomposition is approved", async () => {
    decompArtifacts = [
      artifact("vision", "product-vision", 1),
      artifact("feature", "authentication", 1),
    ];
    db.projectFindFirst.mockImplementation(async () =>
      projectRow("decomposed"),
    );
    latestApproval = {
      id: "audit-decompose",
      userId: "user-a",
      createdAt: new Date("2026-02-01T12:00:00Z"),
      details: {
        kind: "decompose",
        signature: "product-vision@1|authentication@1",
        vision: { name: "product-vision", version: 1 },
        features: [{ name: "authentication", version: 1 }],
      },
    };

    const res = await decomposeGet(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/decompose`),
      params,
    );

    const body = (await res.json()) as { approval: { approved: boolean } };
    expect(body.approval.approved).toBe(true);
  });
});
