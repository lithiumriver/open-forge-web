import Anthropic from "@anthropic-ai/sdk";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PRD Chat Phases 2 & 3 — generation, editing, section regenerate, and THE APPROVAL
 * GATE (PRD-FR-03/04/05/06, NF-02, NF-05).
 *
 * The Anthropic STREAM is mocked (no network) and Prisma is mocked (no DB). Covered:
 *   - generation STREAMS (chunked SSE, not one blob) and persists ONE artifact version
 *     + meters usage on completion;
 *   - an over-limit user is HARD-BLOCKED (429) before any Anthropic call;
 *   - an ABORTED generation persists NO artifact;
 *   - edits save as a NEW version (append-only);
 *   - section regenerate splices ONE section, leaving the others byte-intact;
 *   - approval writes `artifact_approved` (actor/action/timestamp/version) AND
 *     transitions draft -> prd_ready — in one transaction;
 *   - the guard REFUSES the next stage before approval and ALLOWS it after;
 *   - a non-owner gets 404 everywhere and never reaches the model.
 */

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));

const db = vi.hoisted(() => ({
  projectFindFirst: vi.fn(),
  projectUpdate: vi.fn(),
  artifactFindFirst: vi.fn(),
  artifactCreate: vi.fn(),
  artifactUpdateMany: vi.fn(),
  auditCreate: vi.fn(),
  auditFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  usageAggregate: vi.fn(),
  usageCreate: vi.fn(),
  messageFindMany: vi.fn(),
}));
vi.mock("@/lib/db", () => {
  const delegates = {
    project: { findFirst: db.projectFindFirst, update: db.projectUpdate },
    artifact: {
      findFirst: db.artifactFindFirst,
      create: db.artifactCreate,
      updateMany: db.artifactUpdateMany,
    },
    audit: { create: db.auditCreate, findFirst: db.auditFindFirst },
    user: { findUnique: db.userFindUnique },
    usage: { aggregate: db.usageAggregate, create: db.usageCreate },
    message: { findMany: db.messageFindMany },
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
// prompt-cache config stay real, so NF-05 classification is the production path.
const sdk = vi.hoisted(() => ({ streamMessage: vi.fn() }));
vi.mock("@/lib/anthropic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anthropic")>();
  return { ...actual, streamMessage: sdk.streamMessage };
});

import {
  GET as prdGet,
  PUT as prdPut,
} from "@/app/api/projects/[id]/prd/route";
import { POST as approveRoute } from "@/app/api/projects/[id]/prd/approve/route";
import { POST as generateRoute } from "@/app/api/projects/[id]/prd/generate/route";
import { POST as sectionRoute } from "@/app/api/projects/[id]/prd/sections/[number]/route";
import { loadForgeSkill } from "@/lib/forge";
import { resetLlmProvider } from "@/lib/llm";
import { assertPrdApproved, PrdNotApprovedError } from "@/lib/prd";
import { findSection, parseSections } from "@/lib/prd/sections";

const USER_A = { user: { id: "user-a", email: "a@acme.com", isAdmin: false } };
const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const params = { params: Promise.resolve({ id: PROJECT_ID }) };
const sectionParams = (number: string) => ({
  params: Promise.resolve({ id: PROJECT_ID, number }),
});

function projectRow(status = "draft") {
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

/** A three-section stand-in for the 21-section document (the shape is what matters). */
const PRD_BODY =
  "# Forge Web\n\n" +
  "## 1. Overview\n\nThe original overview.\n\n---\n\n" +
  "## 2. Version History\n\nv1 initial.\n\n---\n\n" +
  "## 3. Goals and Non-Goals\n\n### 3.1 Goals\n\n- Ship it\n";

function artifactRow(version = 1, body = PRD_BODY) {
  return {
    id: `artifact-${version}`,
    projectId: PROJECT_ID,
    kind: "prd" as const,
    name: "prd",
    body,
    version,
    isCurrent: true,
    createdAt: new Date("2026-01-02T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
  };
}

/** The project's current PRD, as the mocked DB sees it (`null` = never generated). */
let currentPrd: ReturnType<typeof artifactRow> | null = null;
/** The latest `artifact_approved` audit row, as the mocked DB sees it. */
let latestApproval: {
  id: string;
  userId: string;
  createdAt: Date;
  details: unknown;
} | null = null;

const thread = [
  {
    id: "m1",
    projectId: PROJECT_ID,
    role: "user" as const,
    content: "Build a PRD assistant",
    complete: true,
    clientTurnId: null,
    createdAt: new Date("2026-01-01T00:00:01Z"),
  },
  {
    id: "m2",
    projectId: PROJECT_ID,
    role: "assistant" as const,
    content: "Who is it for?",
    complete: true,
    clientTurnId: null,
    createdAt: new Date("2026-01-01T00:00:02Z"),
  },
  {
    id: "m3",
    projectId: PROJECT_ID,
    role: "user" as const,
    content: "Product leads",
    complete: true,
    clientTurnId: null,
    createdAt: new Date("2026-01-01T00:00:03Z"),
  },
];

function finalMessage(text: string) {
  return {
    id: "msg_prd",
    type: "message",
    role: "assistant",
    model: "claude-opus-4-8",
    stop_reason: "end_turn",
    content: [{ type: "text", text }],
    usage: {
      input_tokens: 500,
      output_tokens: 4_000,
      cache_read_input_tokens: 9_000,
      cache_creation_input_tokens: 0,
    },
  };
}

/** A mocked SDK MessageStream: async-iterable + `finalMessage()` + `abort()`. */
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

function post(
  path: string,
  body?: unknown,
  init: { signal?: AbortSignal } = {},
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

/** The body of the artifact version the code under test wrote (if any). */
function savedBody(): string | undefined {
  const call = db.artifactCreate.mock.calls.at(-1);
  return call?.[0].data.body as string | undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
  // `lib/prd/generate.ts` now goes through `lib/llm`'s provider-neutral facade;
  // select the real anthropic adapter so it drives the SAME mocked
  // `@/lib/anthropic` stream (above) rather than the raw factory (which throws
  // when `LLM_PROVIDER` is unset).
  process.env.LLM_PROVIDER = "anthropic";
  resetLlmProvider();
  authMock.mockResolvedValue(USER_A);
  currentPrd = null;
  latestApproval = null;

  db.projectFindFirst.mockImplementation(async () => projectRow());
  db.projectUpdate.mockImplementation(async ({ data }) => ({
    ...projectRow(),
    ...data,
  }));

  // Serves BOTH access paths: `getCurrentArtifact` (isCurrent) and `saveArtifact`'s
  // head lookup (orderBy version desc).
  db.artifactFindFirst.mockImplementation(async ({ where }) => {
    if (where.isCurrent) {
      return currentPrd;
    }
    return currentPrd ? { version: currentPrd.version } : null;
  });
  db.artifactUpdateMany.mockResolvedValue({ count: currentPrd ? 1 : 0 });
  db.artifactCreate.mockImplementation(async ({ data }) => ({
    id: `artifact-${data.version}`,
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
  db.auditFindFirst.mockImplementation(async () => latestApproval);

  db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: null });
  db.usageAggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: {} });
  db.usageCreate.mockImplementation(async ({ data }) => ({
    id: "usage-1",
    ...data,
  }));

  db.messageFindMany.mockResolvedValue(thread);
});

describe("POST /api/projects/:id/prd/generate (PRD-FR-03, NF-02)", () => {
  it("STREAMS the PRD (chunked SSE, not one blob) and persists ONE version + meters on completion", async () => {
    sdk.streamMessage.mockReturnValue(
      mockStream([
        "# Forge Web\n\n## 1. Overview\n\n",
        "It writes PRDs.\n\n---\n\n",
        "## 2. Version History\n\nv1.\n",
      ]),
    );

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
      params,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );

    const chunks = await readChunks(res);
    // NF-02: the document arrived as SEPARATE frames as it was produced.
    expect(chunks.length).toBeGreaterThan(1);

    const events = sseEvents(chunks);
    expect(events.filter((e) => e.event === "delta")).toHaveLength(3);
    const done = events.at(-1)!;
    expect(done.event).toBe("done");
    expect(done.data.version).toBe(1);
    expect(done.data.artifactId).toBe("artifact-1");

    // Prompt: the verbatim skill, prompt-cached, + the thread + the generate instruction.
    const req = sdk.streamMessage.mock.calls[0][0];
    expect(req.system).toBe(loadForgeSkill("forge-build-prd"));
    expect(req.cacheSystemPrompt).toBe(true);
    expect(req.messages.at(0).role).toBe("user");
    expect(req.messages.at(-1).content).toContain(
      "Write the full Product Requirements Document now",
    );

    // ONE artifact version written, and only at the END of the stream.
    expect(db.artifactCreate).toHaveBeenCalledTimes(1);
    expect(db.artifactCreate.mock.calls[0][0].data).toMatchObject({
      projectId: PROJECT_ID,
      kind: "prd",
      name: "prd",
      version: 1,
      isCurrent: true,
    });
    expect(savedBody()).toContain("## 1. Overview");

    // Metered to the acting user from the final message's own usage.
    expect(db.usageCreate).toHaveBeenCalledTimes(1);
    expect(db.usageCreate.mock.calls[0][0].data).toMatchObject({
      userId: "user-a",
      kind: "prd_generate",
      model: "claude-opus-4-8",
      totalTokens: 13_500,
    });
  });

  it("reports which of the 21 sections the model omitted (shape drift is visible, Open Q#1)", async () => {
    sdk.streamMessage.mockReturnValue(
      mockStream(["## 1. Overview\n\nOnly one section.\n"]),
    );

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
      params,
    );
    const done = sseEvents(await readChunks(res)).at(-1)!;

    expect(done.event).toBe("done");
    expect(done.data.missingSections).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);
  });

  it("HARD-BLOCKS an over-limit user with 429 BEFORE any Anthropic call", async () => {
    db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: 1_000 });
    db.usageAggregate.mockResolvedValue({
      _count: { _all: 3 },
      _sum: { totalTokens: 1_200 },
    });

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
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
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
      params,
    );

    expect(res.status).toBe(404);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });

  it("400s when there is no conversation to build a PRD from", async () => {
    db.messageFindMany.mockResolvedValue([]);

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
      params,
    );

    expect(res.status).toBe(400);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
  });

  it("an ABORTED generation persists NO artifact and meters nothing", async () => {
    let failStream!: (err: unknown) => void;
    const gate = new Promise<void>((_, reject) => {
      failStream = reject;
    });
    const stream = mockStream(["## 1. Overview\n\n", "half a document"], {
      gate,
    });
    stream.abort.mockImplementation(() =>
      failStream(new Error("Request was aborted.")),
    );
    sdk.streamMessage.mockReturnValue(stream);

    const ctrl = new AbortController();
    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/prd/generate`, undefined, {
        signal: ctrl.signal,
      }),
      params,
    );

    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("## 1. Overview");
    ctrl.abort();
    await reader.read().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));

    // The upstream generation was aborted with the client.
    expect(stream.abort).toHaveBeenCalled();
    // NOTHING persisted: no partial PRD artifact, and no usage row.
    expect(db.artifactCreate).not.toHaveBeenCalled();
    expect(db.usageCreate).not.toHaveBeenCalled();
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
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
      params,
    );

    // Headers are already on the wire, so the failure is a typed FRAME.
    expect(res.status).toBe(200);
    const events = sseEvents(await readChunks(res));
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("error");
    expect(events[0].data).toMatchObject({ code: "rate_limit", status: 429 });
    expect(db.artifactCreate).not.toHaveBeenCalled();
    expect(db.usageCreate).not.toHaveBeenCalled();
  });
});

describe("PUT /api/projects/:id/prd — in-app edits (PRD-FR-04, §6 scenario #2)", () => {
  it("saves the edited body as a NEW version (the prior one is retained)", async () => {
    currentPrd = artifactRow(1);
    const edited = PRD_BODY.replace(
      "The original overview.",
      "My hand-edited overview.",
    );

    const res = await prdPut(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/prd`, {
        method: "PUT",
        body: JSON.stringify({ body: edited }),
      }),
      params,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { artifact: { version: number } };
    expect(body.artifact.version).toBe(2); // append-only: v1 is untouched

    expect(db.artifactCreate).toHaveBeenCalledTimes(1);
    expect(db.artifactCreate.mock.calls[0][0].data).toMatchObject({
      kind: "prd",
      name: "prd",
      version: 2,
    });
    expect(savedBody()).toContain("My hand-edited overview.");
    // The persistence layer audits the save in the same transaction.
    expect(db.auditCreate.mock.calls.map((c) => c[0].data.action)).toContain(
      "artifact_saved",
    );
  });

  it("400s an empty body and 404s a non-owner", async () => {
    const empty = await prdPut(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/prd`, {
        method: "PUT",
        body: JSON.stringify({ body: "   " }),
      }),
      params,
    );
    expect(empty.status).toBe(400);

    db.projectFindFirst.mockResolvedValue(null);
    const foreign = await prdPut(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/prd`, {
        method: "PUT",
        body: JSON.stringify({ body: "# Mine now" }),
      }),
      params,
    );
    expect(foreign.status).toBe(404);
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });

  it("GET returns the current PRD and its approval state", async () => {
    currentPrd = artifactRow(3);

    const res = await prdGet(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/prd`),
      params,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      artifact: { version: number };
      approval: { approved: boolean; currentVersion: number };
    };
    expect(body.artifact.version).toBe(3);
    expect(body.approval).toMatchObject({ approved: false, currentVersion: 3 });
  });
});

describe("POST /api/projects/:id/prd/sections/:number — regenerate (PRD-FR-05)", () => {
  it("streams the new section and saves a version with EVERY OTHER SECTION byte-intact", async () => {
    currentPrd = artifactRow(1);
    sdk.streamMessage.mockReturnValue(
      mockStream(["## 1. Overview\n\n", "A much sharper overview.\n"]),
    );

    const res = await sectionRoute(
      post(`/api/projects/${PROJECT_ID}/prd/sections/1`, {
        instruction: "sharpen it",
      }),
      sectionParams("1"),
    );

    expect(res.status).toBe(200);
    const events = sseEvents(await readChunks(res));
    expect(events.filter((e) => e.event === "delta").length).toBeGreaterThan(1);
    const done = events.at(-1)!;
    expect(done.event).toBe("done");
    expect(done.data).toMatchObject({ version: 2, section: 1, fromVersion: 1 });

    // The prompt carries the FULL PRD as context plus the target section.
    const req = sdk.streamMessage.mock.calls[0][0];
    expect(req.system).toBe(loadForgeSkill("forge-build-prd"));
    expect(req.messages[0].content).toContain(PRD_BODY);
    expect(req.messages[0].content).toContain('Rewrite section 1 ("Overview")');
    expect(req.messages[0].content).toContain("sharpen it");

    // The SAVED document: section 1 rewritten, sections 2 and 3 byte-identical.
    const saved = savedBody()!;
    expect(findSection(saved, 1)!.text).toContain("A much sharper overview.");
    expect(findSection(saved, 2)!.text).toBe(findSection(PRD_BODY, 2)!.text);
    expect(findSection(saved, 3)!.text).toBe(findSection(PRD_BODY, 3)!.text);
    expect(parseSections(saved)).toHaveLength(3);
    expect(saved.startsWith("# Forge Web\n\n")).toBe(true);
    expect(db.artifactCreate).toHaveBeenCalledTimes(1);
    expect(db.usageCreate.mock.calls[0][0].data.kind).toBe("prd_section");
  });

  it("404s when the project has no PRD yet, before any Anthropic call", async () => {
    currentPrd = null;

    const res = await sectionRoute(
      post(`/api/projects/${PROJECT_ID}/prd/sections/1`),
      sectionParams("1"),
    );

    expect(res.status).toBe(404);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
  });

  it("404s a section the PRD does not have, before any Anthropic call", async () => {
    currentPrd = artifactRow(1);

    const res = await sectionRoute(
      post(`/api/projects/${PROJECT_ID}/prd/sections/17`),
      sectionParams("17"),
    );

    expect(res.status).toBe(404);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });

  it("a FAILED regeneration leaves the PRD untouched (no new version)", async () => {
    currentPrd = artifactRow(1);
    sdk.streamMessage.mockImplementation(() => {
      throw new Error("upstream exploded");
    });

    const res = await sectionRoute(
      post(`/api/projects/${PROJECT_ID}/prd/sections/2`),
      sectionParams("2"),
    );

    const events = sseEvents(await readChunks(res));
    expect(events.at(-1)!.event).toBe("error");
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });

  it("HARD-BLOCKS an over-limit user with 429 before any Anthropic call", async () => {
    currentPrd = artifactRow(1);
    db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: 100 });
    db.usageAggregate.mockResolvedValue({
      _count: { _all: 1 },
      _sum: { totalTokens: 500 },
    });

    const res = await sectionRoute(
      post(`/api/projects/${PROJECT_ID}/prd/sections/1`),
      sectionParams("1"),
    );

    expect(res.status).toBe(429);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/:id/prd/approve — THE GATE (PRD-FR-06 / AP-01)", () => {
  it("audits the approval (actor/action/timestamp/version) AND transitions draft -> prd_ready", async () => {
    currentPrd = artifactRow(2);

    const res = await approveRoute(
      post(`/api/projects/${PROJECT_ID}/prd/approve`),
      params,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      project: { status: string };
      approval: {
        approved: boolean;
        approvedVersion: number;
        approvedBy: string;
        approvedAt: string;
      };
    };
    expect(body.project.status).toBe("prd_ready");
    expect(body.approval).toMatchObject({
      approved: true,
      approvedVersion: 2,
      approvedBy: "user-a",
    });

    // The state machine advanced...
    expect(db.projectUpdate).toHaveBeenCalledTimes(1);
    expect(db.projectUpdate.mock.calls[0][0].data).toMatchObject({
      status: "prd_ready",
    });

    // ...and BOTH audit rows were written (in the same transaction as the update).
    const audits = db.auditCreate.mock.calls.map((c) => c[0].data);
    expect(audits.map((a) => a.action)).toEqual([
      "status_changed",
      "artifact_approved",
    ]);
    expect(audits[0].details).toEqual({ from: "draft", to: "prd_ready" });
    expect(audits[1]).toMatchObject({
      projectId: PROJECT_ID,
      userId: "user-a", // the ACTOR
      action: "artifact_approved",
      details: { kind: "prd", name: "prd", version: 2 }, // WHAT was approved
    });
    // WHEN is the DB/server clock, not anything the caller supplied.
    expect(body.approval.approvedAt).toBeDefined();
  });

  it("404s when there is no PRD to approve — and writes nothing", async () => {
    currentPrd = null;

    const res = await approveRoute(
      post(`/api/projects/${PROJECT_ID}/prd/approve`),
      params,
    );

    expect(res.status).toBe(404);
    expect(db.projectUpdate).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();
  });

  it("a NON-OWNER cannot approve (404, nothing written)", async () => {
    currentPrd = artifactRow(1);
    db.projectFindFirst.mockResolvedValue(null);

    const res = await approveRoute(
      post(`/api/projects/${PROJECT_ID}/prd/approve`),
      params,
    );

    expect(res.status).toBe(404);
    expect(db.projectUpdate).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();
  });

  it("re-approving an ALREADY-ADVANCED project audits the new version without a redundant transition", async () => {
    currentPrd = artifactRow(5);
    db.projectFindFirst.mockImplementation(async () => projectRow("prd_ready"));

    const res = await approveRoute(
      post(`/api/projects/${PROJECT_ID}/prd/approve`),
      params,
    );

    expect(res.status).toBe(200);
    expect(db.projectUpdate).not.toHaveBeenCalled();
    const audits = db.auditCreate.mock.calls.map((c) => c[0].data);
    expect(audits.map((a) => a.action)).toEqual(["artifact_approved"]);
    expect(audits[0].details).toMatchObject({ version: 5 });
  });
});

describe("assertPrdApproved — the pipeline is LOCKED until approval (§6 scenario #4)", () => {
  const approvalRow = (version: number) => ({
    id: "audit-approve",
    userId: "user-a",
    createdAt: new Date("2026-02-01T12:00:00Z"),
    details: { kind: "prd", name: "prd", version },
  });

  it("REFUSES the next stage when no PRD exists", async () => {
    currentPrd = null;

    await expect(
      assertPrdApproved("user-a", PROJECT_ID),
    ).rejects.toBeInstanceOf(PrdNotApprovedError);
  });

  it("REFUSES the next stage when the PRD exists but was never approved", async () => {
    currentPrd = artifactRow(1);
    latestApproval = null;

    await expect(assertPrdApproved("user-a", PROJECT_ID)).rejects.toMatchObject(
      {
        status: 409,
        code: "PRD_NOT_APPROVED",
      },
    );
  });

  it("ALLOWS the next stage once the CURRENT version is approved", async () => {
    currentPrd = artifactRow(2);
    latestApproval = approvalRow(2);
    db.projectFindFirst.mockImplementation(async () => projectRow("prd_ready"));

    const state = await assertPrdApproved("user-a", PROJECT_ID);

    expect(state).toMatchObject({
      approved: true,
      approvedVersion: 2,
      currentVersion: 2,
      status: "prd_ready",
    });
  });

  it("RE-LOCKS the pipeline when the PRD is edited after approval (v3 > approved v2)", async () => {
    currentPrd = artifactRow(3); // an edit created version 3...
    latestApproval = approvalRow(2); // ...but only version 2 was ever approved
    db.projectFindFirst.mockImplementation(async () => projectRow("prd_ready"));

    await expect(assertPrdApproved("user-a", PROJECT_ID)).rejects.toThrow(
      /changed since it was approved/,
    );
  });

  it("REFUSES a non-owner (404, not a leak)", async () => {
    db.projectFindFirst.mockResolvedValue(null);

    await expect(
      assertPrdApproved("intruder", PROJECT_ID),
    ).rejects.toMatchObject({ status: 404 });
  });
});
