import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PRD Chat — FORMAL ACCEPTANCE SUITE (feature docs/features/prd-chat.md §7).
 *
 * This suite states each of the FIVE key §6/§7 scenarios as an explicit acceptance
 * assertion and drives them through the REAL routes and REAL pure libraries, with only
 * the two external seams faked: the Anthropic STREAM (`lib/anthropic.streamMessage`)
 * and Prisma (`lib/db`). Nothing hits the network or a database here.
 *
 *   §7 Acceptance #1/#2 — a user chats an idea, is asked clarifying questions, and
 *                          receives a complete, editable 21-section PRD.
 *   §7 Acceptance #2    — edits to the PRD persist as new versions (append-only).
 *   §7 Acceptance #3    — iterative refinement: one section regenerates, the rest
 *                          stay byte-identical.
 *   §7 Acceptance #4    — the next stage cannot run until the PRD is approved, and
 *                          approval is audited.
 *   §6 scenario #5      — a dropped chat stream recovers without corrupting the thread.
 *   + the over-limit HARD BLOCK (ADMIN-FR-03): refused with 429 BEFORE any model call.
 *
 * HONESTY NOTE: because the model output is supplied by the mock, the "21 sections"
 * assertions prove the PRODUCTION PIPELINE + PARSER (generation route -> section
 * enumeration -> persistence contract), NOT the live model's fidelity to the format.
 * Genuine cross-reload PERSISTENCE (scenario #2/#4/#5) is proven against a real
 * Postgres in `tests/prd-chat-acceptance.integration.test.ts` (gated on RUN_DB_TESTS).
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
  messageCreate: vi.fn(),
  messageFindFirst: vi.fn(),
  messageFindMany: vi.fn(),
  messageDeleteMany: vi.fn(),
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
    message: {
      create: db.messageCreate,
      findFirst: db.messageFindFirst,
      findMany: db.messageFindMany,
      deleteMany: db.messageDeleteMany,
    },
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
// prompt-cache config stay REAL, so NF-05 classification is the production path.
const sdk = vi.hoisted(() => ({ streamMessage: vi.fn() }));
vi.mock("@/lib/anthropic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anthropic")>();
  return { ...actual, streamMessage: sdk.streamMessage };
});

import { POST as chatRoute } from "@/app/api/chat/route";
import { PUT as prdPut } from "@/app/api/projects/[id]/prd/route";
import { POST as approveRoute } from "@/app/api/projects/[id]/prd/approve/route";
import { POST as generateRoute } from "@/app/api/projects/[id]/prd/generate/route";
import { POST as sectionRoute } from "@/app/api/projects/[id]/prd/sections/[number]/route";
import { toMessageParams, type ChatTurn } from "@/lib/chat/messages";
import { resetLlmProvider } from "@/lib/llm";
import { assertPrdApproved, PrdNotApprovedError } from "@/lib/prd";
import {
  findSection,
  parseSections,
  PRD_SECTION_COUNT,
  sectionNumbers,
  spliceSection,
} from "@/lib/prd/sections";

const USER_A = { user: { id: "user-a", email: "a@acme.com", isAdmin: false } };
const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const params = { params: Promise.resolve({ id: PROJECT_ID }) };
const sectionParams = (number: string) => ({
  params: Promise.resolve({ id: PROJECT_ID, number }),
});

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

/**
 * A canonical, COMPLETE 21-section PRD in the exact shape the skill produces:
 * `---` rules between sections, a numbered sub-heading (`### 3.1`) that must not be
 * mistaken for a top-level section, and a fenced block (§7) whose contents LOOK like
 * headings but must not be parsed as sections.
 */
function canonicalPrdSection(n: number): string {
  const title = TITLES[n - 1];
  let body = `Body of section ${n}.`;
  if (n === 3) {
    body += "\n\n### 3.1 Goals\n\n- Ship v1\n\n### 3.2 Non-Goals\n\n- Not this";
  }
  if (n === 7) {
    body +=
      "\n\n```md\n# Not a heading\n## 1. Not a section either\n```\n\n~~~bash\n# comment, not a heading\necho hi\n~~~";
  }
  return `## ${n}. ${title}\n\n${body}\n`;
}

const CANONICAL_PRD =
  "# Forge Web\n\n" +
  Array.from({ length: PRD_SECTION_COUNT }, (_, i) =>
    canonicalPrdSection(i + 1),
  ).join("\n---\n\n");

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

function artifactRow(version = 1, body = CANONICAL_PRD) {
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

const userTurnRow = {
  id: "00000000-0000-7000-8000-000000000001",
  projectId: PROJECT_ID,
  role: "user" as const,
  content: "Build a PRD assistant",
  complete: true,
  clientTurnId: null,
  createdAt: new Date("2026-01-01T00:00:01Z"),
};

const thread = [
  { ...userTurnRow },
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
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-4-8",
    stop_reason: "end_turn",
    content: [{ type: "text", text }],
    usage: {
      input_tokens: 120,
      output_tokens: 30,
      cache_read_input_tokens: 900,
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

/** Split a full 21-section document into a plausible set of streamed chunks. */
function chunked(doc: string, parts = 4): string[] {
  const size = Math.ceil(doc.length / parts);
  const out: string[] = [];
  for (let i = 0; i < doc.length; i += size) {
    out.push(doc.slice(i, i + size));
  }
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
  // The chat AND generate/section routes now go through `lib/llm`'s
  // provider-neutral facade; select the real anthropic adapter so it drives
  // the SAME mocked `lib/anthropic` stream (above) rather than the raw
  // factory (which throws when `LLM_PROVIDER` is unset).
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

  db.artifactFindFirst.mockImplementation(async ({ where }) => {
    if (where.isCurrent) {
      return currentPrd;
    }
    return currentPrd ? { version: currentPrd.version } : null;
  });
  db.artifactUpdateMany.mockImplementation(async () => ({
    count: currentPrd ? 1 : 0,
  }));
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

  db.messageDeleteMany.mockResolvedValue({ count: 0 });
  db.messageFindFirst.mockResolvedValue(null);
  db.messageCreate.mockImplementation(async ({ data }) => ({
    id: "generated-id",
    clientTurnId: null,
    createdAt: new Date(),
    ...data,
  }));
  db.messageFindMany.mockResolvedValue(thread);
});

/* ────────────────────────────────────────────────────────────────────────────
 * ACCEPTANCE #1/#2 — clarifying loop -> complete, editable 21-section PRD.
 * ──────────────────────────────────────────────────────────────────────────── */
describe("Acceptance #1/#2 — clarifying loop → complete 21-section PRD", () => {
  it("a chat turn asks a CLARIFYING question and persists user then assistant, in order (multi-turn loop)", async () => {
    // Only the last user turn exists yet; the assistant reply is what we stream now.
    db.messageFindMany.mockResolvedValue([userTurnRow]);
    sdk.streamMessage.mockReturnValue(mockStream(["Who ", "is it ", "for?"]));

    const res = await chatRoute(
      post("/api/chat", {
        projectId: PROJECT_ID,
        content: "Build a PRD assistant",
      }),
    );

    expect(res.status).toBe(200);
    const events = sseEvents(await readChunks(res));
    // The clarifying question streamed as SEPARATE frames (NF-02), not one blob.
    expect(events.filter((e) => e.event === "delta").length).toBeGreaterThan(1);
    expect(events.at(-1)!.event).toBe("done");

    // The thread grew by user-then-assistant, in that order.
    const roles = db.messageCreate.mock.calls.map((c) => c[0].data.role);
    expect(roles).toEqual(["user", "assistant"]);
    expect(db.messageCreate.mock.calls[1][0].data).toMatchObject({
      role: "assistant",
      content: "Who is it for?",
      complete: true,
    });
  });

  it("generation STREAMS (chunked, not one blob) a COMPLETE 21-section PRD and persists it as the current `prd` version", async () => {
    sdk.streamMessage.mockReturnValue(mockStream(chunked(CANONICAL_PRD)));

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
      params,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );

    const events = sseEvents(await readChunks(res));
    // NF-02: chunked delivery.
    expect(events.filter((e) => e.event === "delta").length).toBeGreaterThan(1);
    const done = events.at(-1)!;
    expect(done.event).toBe("done");
    expect(done.data.version).toBe(1);
    // A COMPLETE document: the route reports ZERO missing sections.
    expect(done.data.missingSections).toEqual([]);

    // ONE `prd` artifact version persisted at completion, marked current.
    expect(db.artifactCreate).toHaveBeenCalledTimes(1);
    expect(db.artifactCreate.mock.calls[0][0].data).toMatchObject({
      projectId: PROJECT_ID,
      kind: "prd",
      name: "prd",
      version: 1,
      isCurrent: true,
    });

    // PROOF (pipeline + parser): the SAVED document enumerates all 21 top-level
    // numbered sections, in order — the `### 3.1` sub-heading and the fenced `## 1.`
    // are NOT mistaken for sections.
    const saved = savedBody()!;
    expect(sectionNumbers(saved)).toEqual(
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
    expect(parseSections(saved)).toHaveLength(21);
    expect(findSection(saved, 3)!.text).toContain("### 3.1 Goals");
    expect(findSection(saved, 7)!.text).toContain("## 1. Not a section either");

    // Metered to the acting user on completion.
    expect(db.usageCreate).toHaveBeenCalledTimes(1);
    expect(db.usageCreate.mock.calls[0][0].data).toMatchObject({
      userId: "user-a",
      kind: "prd_generate",
    });
  });

  it("shape drift is VISIBLE: a short document reports exactly the missing section numbers (Open Q#1)", async () => {
    sdk.streamMessage.mockReturnValue(
      mockStream(["## 1. Overview\n\nOnly one section.\n"]),
    );

    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
      params,
    );
    const done = sseEvents(await readChunks(res)).at(-1)!;

    expect(done.data.missingSections).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ACCEPTANCE #2 — edits persist as new versions (append-only).
 * Genuine cross-RELOAD persistence is proven in the integration suite; here we
 * assert the route CONTRACT: an edit writes version N+1 (v1 untouched).
 * ──────────────────────────────────────────────────────────────────────────── */
describe("Acceptance #2 — in-app edits save as a new version (append-only)", () => {
  it("PUT of an edited body writes version 2 and audits the save; v1 is never overwritten", async () => {
    currentPrd = artifactRow(1);
    const edited = CANONICAL_PRD.replace(
      "Body of section 1.",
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
    expect(
      ((await res.json()) as { artifact: { version: number } }).artifact
        .version,
    ).toBe(2);
    expect(db.artifactCreate).toHaveBeenCalledTimes(1);
    expect(db.artifactCreate.mock.calls[0][0].data).toMatchObject({
      kind: "prd",
      name: "prd",
      version: 2,
    });
    expect(savedBody()).toContain("My hand-edited overview.");
    // The prior current version is demoted (not deleted) in the same transaction.
    expect(db.artifactUpdateMany).toHaveBeenCalled();
    expect(db.auditCreate.mock.calls.map((c) => c[0].data.action)).toContain(
      "artifact_saved",
    );
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ACCEPTANCE #3 — regenerate ONE section, the rest stay byte-identical.
 * ──────────────────────────────────────────────────────────────────────────── */
describe("Acceptance #3 — section regenerate leaves every other section byte-intact", () => {
  it("regenerating section 1 rewrites ONLY section 1; sections 2..21 are byte-for-byte unchanged", async () => {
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
    const done = sseEvents(await readChunks(res)).at(-1)!;
    expect(done.data).toMatchObject({ version: 2, section: 1, fromVersion: 1 });

    const saved = savedBody()!;
    // The target changed...
    expect(findSection(saved, 1)!.text).toContain("A much sharper overview.");
    // ...and EVERY other section is identical bytes to the original — including the
    // `### 3.1` sub-heading in §3 and the fenced `## 1.` in §7.
    for (let n = 2; n <= 21; n += 1) {
      expect(findSection(saved, n)!.text).toBe(
        findSection(CANONICAL_PRD, n)!.text,
      );
    }
    expect(sectionNumbers(saved)).toHaveLength(21);
    expect(db.artifactCreate).toHaveBeenCalledTimes(1);
    expect(db.usageCreate.mock.calls[0][0].data.kind).toBe("prd_section");
  });

  it("a FAILED regeneration leaves the PRD UNTOUCHED (no new version, nothing metered)", async () => {
    currentPrd = artifactRow(1);
    sdk.streamMessage.mockImplementation(() => {
      throw new Error("upstream exploded");
    });

    const res = await sectionRoute(
      post(`/api/projects/${PROJECT_ID}/prd/sections/2`),
      sectionParams("2"),
    );

    expect(sseEvents(await readChunks(res)).at(-1)!.event).toBe("error");
    expect(db.artifactCreate).not.toHaveBeenCalled();
    expect(db.usageCreate).not.toHaveBeenCalled();
  });

  it("the PURE splice is the load-bearing guarantee: fenced `#` and `### 3.1` never split a section", () => {
    // Directly exercise the production splice on the canonical doc (§6 #3 traps).
    const after = spliceSection(
      CANONICAL_PRD,
      7,
      "## 7. Technical Architecture\n\nRewritten.\n\n```ts\n// ## 1. still not a heading\nconst x = 1;\n```",
    );
    expect(sectionNumbers(after)).toEqual(sectionNumbers(CANONICAL_PRD));
    expect(findSection(after, 7)!.text).toContain("const x = 1;");
    // The `### 3.1` sub-heading in §3 survived untouched.
    expect(findSection(after, 3)!.text).toBe(
      findSection(CANONICAL_PRD, 3)!.text,
    );
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ACCEPTANCE #4 — the pipeline is LOCKED until approval, and approval is audited.
 * ──────────────────────────────────────────────────────────────────────────── */
describe("Acceptance #4 — pipeline locked until approved, approval is audited", () => {
  it("assertPrdApproved THROWS (PrdNotApprovedError, 409) when the PRD was never approved", async () => {
    currentPrd = artifactRow(1);
    latestApproval = null;

    await expect(
      assertPrdApproved("user-a", PROJECT_ID),
    ).rejects.toBeInstanceOf(PrdNotApprovedError);
    await expect(assertPrdApproved("user-a", PROJECT_ID)).rejects.toMatchObject(
      {
        status: 409,
        code: "PRD_NOT_APPROVED",
      },
    );
  });

  it("POST /approve transitions draft → prd_ready AND writes an artifact_approved audit row (actor/action/version), transactionally", async () => {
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
      };
    };
    expect(body.project.status).toBe("prd_ready");
    expect(body.approval).toMatchObject({
      approved: true,
      approvedVersion: 2,
      approvedBy: "user-a",
    });

    // The state advanced and BOTH audit rows were written in the same transaction.
    expect(db.projectUpdate).toHaveBeenCalledTimes(1);
    const audits = db.auditCreate.mock.calls.map((c) => c[0].data);
    expect(audits.map((a) => a.action)).toEqual([
      "status_changed",
      "artifact_approved",
    ]);
    expect(audits[1]).toMatchObject({
      projectId: PROJECT_ID,
      userId: "user-a",
      action: "artifact_approved",
      details: { kind: "prd", name: "prd", version: 2 },
    });
  });

  it("assertPrdApproved PASSES once the CURRENT version is approved", async () => {
    currentPrd = artifactRow(2);
    latestApproval = {
      id: "a",
      userId: "user-a",
      createdAt: new Date("2026-02-01T12:00:00Z"),
      details: { kind: "prd", name: "prd", version: 2 },
    };
    db.projectFindFirst.mockImplementation(async () => projectRow("prd_ready"));

    expect(await assertPrdApproved("user-a", PROJECT_ID)).toMatchObject({
      approved: true,
      approvedVersion: 2,
      currentVersion: 2,
      status: "prd_ready",
    });
  });

  it("version-strict RE-LOCK: an edit after approval (v3 > approved v2) makes the guard THROW again", async () => {
    currentPrd = artifactRow(3);
    latestApproval = {
      id: "a",
      userId: "user-a",
      createdAt: new Date("2026-02-01T12:00:00Z"),
      details: { kind: "prd", name: "prd", version: 2 },
    };
    db.projectFindFirst.mockImplementation(async () => projectRow("prd_ready"));

    await expect(assertPrdApproved("user-a", PROJECT_ID)).rejects.toThrow(
      /changed since it was approved/,
    );
  });

  it("a NON-OWNER cannot approve (404) and cannot pass the guard (404) — nothing written", async () => {
    currentPrd = artifactRow(1);
    db.projectFindFirst.mockResolvedValue(null);

    const res = await approveRoute(
      post(`/api/projects/${PROJECT_ID}/prd/approve`),
      params,
    );
    expect(res.status).toBe(404);
    expect(db.projectUpdate).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();

    await expect(
      assertPrdApproved("intruder", PROJECT_ID),
    ).rejects.toMatchObject({ status: 404 });
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * §6 scenario #5 — a dropped chat stream recovers without corrupting the thread.
 * ──────────────────────────────────────────────────────────────────────────── */
describe("Scenario #5 — a dropped stream recovers without corrupting the thread", () => {
  it("an aborted stream leaves NO complete assistant turn — only an INERT partial (complete:false) — and meters nothing", async () => {
    db.messageFindMany.mockResolvedValue([userTurnRow]);
    let failStream!: (err: unknown) => void;
    const gate = new Promise<void>((_, reject) => {
      failStream = reject;
    });
    const stream = mockStream(["Half ", "an answer"], { gate });
    stream.abort.mockImplementation(() =>
      failStream(new Error("Request was aborted.")),
    );
    sdk.streamMessage.mockReturnValue(stream);

    const ctrl = new AbortController();
    const res = await chatRoute(
      post(
        "/api/chat",
        { projectId: PROJECT_ID, content: "hi" },
        {
          signal: ctrl.signal,
        },
      ),
    );

    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("Half ");
    ctrl.abort();
    await reader.read().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));

    expect(stream.abort).toHaveBeenCalled();
    // Two writes: the user turn and the partial. The partial is INCOMPLETE.
    expect(db.messageCreate).toHaveBeenCalledTimes(2);
    expect(db.messageCreate.mock.calls[1][0].data).toMatchObject({
      role: "assistant",
      content: "Half ",
      complete: false,
    });
    // NO complete assistant turn was committed — the thread is not corrupt.
    const completeAssistant = db.messageCreate.mock.calls.filter(
      (c) => c[0].data.role === "assistant" && c[0].data.complete,
    );
    expect(completeAssistant).toHaveLength(0);
    // Nothing metered on failure.
    expect(db.usageCreate).not.toHaveBeenCalled();
  });

  it("a dropped stream's partial is EXCLUDED from the model context (toMessageParams drops complete:false)", () => {
    const turns: ChatTurn[] = [
      { ...userTurnRow, content: "an idea" },
      {
        id: "partial",
        projectId: PROJECT_ID,
        role: "assistant",
        content: "Half an ans",
        complete: false,
        clientTurnId: null,
        createdAt: new Date("2026-01-01T00:00:02Z"),
      },
      {
        id: "u2",
        projectId: PROJECT_ID,
        role: "user",
        content: "retry",
        complete: true,
        clientTurnId: null,
        createdAt: new Date("2026-01-01T00:00:03Z"),
      },
    ];
    // The partial never reaches Claude.
    expect(toMessageParams(turns)).toEqual([
      { role: "user", content: "an idea" },
      { role: "user", content: "retry" },
    ]);
  });

  it("the NEXT turn PRUNES the partial and still works (thread stays consistent)", async () => {
    db.messageFindMany.mockResolvedValue([userTurnRow]);
    sdk.streamMessage.mockReturnValue(mockStream(["A ", "fresh ", "answer"]));

    const res = await chatRoute(
      post("/api/chat", { projectId: PROJECT_ID, content: "try again" }),
    );
    const events = sseEvents(await readChunks(res));

    // Appending the new turn deletes any incomplete partial first.
    expect(db.messageDeleteMany).toHaveBeenCalledWith({
      where: { projectId: PROJECT_ID, complete: false },
    });
    expect(events.at(-1)!.event).toBe("done");
    expect(db.messageCreate.mock.calls.at(-1)![0].data).toMatchObject({
      role: "assistant",
      content: "A fresh answer",
      complete: true,
    });
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * OVER-LIMIT HARD BLOCK (ADMIN-FR-03) — refused with 429 BEFORE any model call.
 * ──────────────────────────────────────────────────────────────────────────── */
describe("Over-limit hard block — 429 before any Anthropic call", () => {
  beforeEach(() => {
    db.userFindUnique.mockResolvedValue({ monthlyTokenLimit: 1_000 });
    db.usageAggregate.mockResolvedValue({
      _count: { _all: 3 },
      _sum: { totalTokens: 1_200 },
    });
  });

  it("/api/chat refuses an over-limit user (429) and never calls Anthropic or writes a turn", async () => {
    const res = await chatRoute(
      post("/api/chat", { projectId: PROJECT_ID, content: "hi" }),
    );

    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "USAGE_LIMIT_EXCEEDED",
    );
    expect(sdk.streamMessage).not.toHaveBeenCalled();
    expect(db.messageCreate).not.toHaveBeenCalled();
  });

  it("PRD generate refuses an over-limit user (429) and never calls Anthropic", async () => {
    const res = await generateRoute(
      post(`/api/projects/${PROJECT_ID}/prd/generate`),
      params,
    );

    expect(res.status).toBe(429);
    expect(sdk.streamMessage).not.toHaveBeenCalled();
    expect(db.artifactCreate).not.toHaveBeenCalled();
  });
});
