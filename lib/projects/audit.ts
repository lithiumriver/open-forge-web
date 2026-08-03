import "server-only";

import { prisma } from "@/lib/db";
import type { AuditAction as PrismaAuditAction } from "@/lib/generated/prisma/enums";
import type { AuditModel } from "@/lib/generated/prisma/models/Audit";
import type { Prisma } from "@/lib/generated/prisma/client";

import type { ArtifactKind } from "./artifacts";
import { InvalidAuditError } from "./errors";
import { assertOwnedProject } from "./ownership";
import type { ProjectStatus } from "./state-machine";

/**
 * The AUDIT SEAM (Projects & State Phase 3 — PROJ-FR-04, SP-06, Acceptance §7 #4:
 * "a per-project audit log records approvals and actions"; key scenario #4: "each
 * approval writes an audit entry with actor, action, timestamp").
 *
 * This module is the ONE place the application writes an audit row, and the one
 * place it reads them back. It is deliberately PURE of the HTTP layer (no
 * `next/server`, no `@/lib/session`), exactly like the rest of `lib/projects` —
 * so PRD Chat, the decomposition pipeline and the orchestrated build can all call
 * it from wherever they run (route handler, script, background worker).
 *
 * ## Primary intended use: approval checkpoints
 *
 * The Forge `implement-approval-checkpoint` pattern requires an audit write on
 * EVERY approval. That is a one-liner through this seam:
 *
 * ```ts
 * await recordAudit({
 *   projectId, userId,                       // WHO approved (the actor)
 *   action: "artifact_approved",             // WHAT they did
 *   details: { kind: "prd", name: "prd", version: 3 },  // WHAT they approved
 * });                                        // WHEN is `createdAt` (server clock)
 * ```
 *
 * No approval UI exists yet, so `artifact_approved` /`build_action_approved` /
 * `build_action_denied` currently have no callers — they are the seam other
 * features plug into. The actions that DO exist today are already wired
 * (`project_created`, `status_changed`, `artifact_saved`, `export_downloaded`),
 * which is what makes Acceptance §7 #4 real rather than theoretical.
 *
 * ## Append-only
 *
 * The only writer here is an INSERT. There is deliberately no `updateAudit` /
 * `deleteAudit` — a trail the app can rewrite is not a trail. Rows leave the table
 * exactly one way: the `ON DELETE CASCADE` from their project (see schema.prisma).
 *
 * ## Atomicity: an action and its audit row cannot diverge
 *
 * {@link recordAudit} takes an optional Prisma transaction client, so the audit
 * INSERT joins the SAME transaction as the action it records. Every wired caller
 * uses it that way:
 *
 *   - `saveArtifact` (artifacts.ts) — inside the transaction that already demotes
 *     the previous version and inserts the new one, so a saved version without an
 *     `artifact_saved` row (or vice versa) is impossible.
 *   - `createProject` / `updateProject` (repository.ts) — the write and its audit
 *     row are wrapped in one transaction.
 *   - `export_downloaded` is the exception: a download performs no DB write of its
 *     own, so there is no transaction to join. It is recorded after the bytes are
 *     assembled but before they are returned.
 *
 * ## SP-07 — never persist secrets
 *
 * `details` records only WHAT was acted on (artifact kind/name/version, status
 * from/to). Two guards keep it that way:
 *   1. It is TYPED PER ACTION ({@link AuditDetailsByAction}) — a closed map, not a
 *      free-form blob, so a caller cannot smuggle arbitrary payloads past the
 *      compiler.
 *   2. {@link recordAudit} additionally rejects secret-looking keys and oversized
 *      payloads AT RUNTIME, because types vanish at the JS boundary.
 */

/** An audit row as returned by Prisma (source of truth for the shape). */
export type Audit = AuditModel;

/** Every action the audit log can record. */
export const AUDIT_ACTIONS = [
  "project_created",
  "project_deleted",
  "status_changed",
  "artifact_saved",
  "artifact_approved",
  "export_downloaded",
  "build_action_approved",
  "build_action_denied",
] as const;

/**
 * The action vocabulary. Exported so callers cannot invent unstructured strings —
 * an action is either in this union (and in the DB enum) or it does not compile.
 */
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

// Compile-time guard: this union and Prisma's generated enum must stay identical.
type _AssertLocalIsPrisma = AuditAction extends PrismaAuditAction
  ? true
  : never;
type _AssertPrismaIsLocal = PrismaAuditAction extends AuditAction
  ? true
  : never;
const _actionEnumsMatch: [_AssertLocalIsPrisma, _AssertPrismaIsLocal] = [
  true,
  true,
];
void _actionEnumsMatch;

/** True when `value` is one of the known audit actions. */
export function isAuditAction(value: unknown): value is AuditAction {
  return (
    typeof value === "string" &&
    (AUDIT_ACTIONS as readonly string[]).includes(value)
  );
}

/** Which artifact an artifact-scoped action acted on. */
export interface ArtifactRef {
  readonly kind: ArtifactKind;
  readonly name: string;
  readonly version: number;
}

/**
 * Which decomposition was approved (Pipeline Phase 1 — PIPE-FR-01). Unlike a PRD
 * approval (one `prd` artifact), a decompose approval names a SET: the product vision
 * plus every feature document, at their approved versions. `signature` is a stable,
 * order-independent digest of those versions so the approval can be compared against
 * the current decomposition to detect edits (re-lock), mirroring the PRD gate.
 */
export interface DecompositionApprovalRef {
  readonly kind: "decompose";
  readonly signature: string;
  readonly vision: { readonly name: string; readonly version: number };
  readonly features: ReadonlyArray<{
    readonly name: string;
    readonly version: number;
  }>;
}

/**
 * Which build action was approved/denied. reserved/unused (agent-team + build scope
 * removed) — kept small and non-secret (a tool name and a human summary, never the
 * tool's arguments, which could carry credentials — SP-07).
 */
export interface BuildActionRef {
  readonly tool?: string;
  readonly summary?: string;
}

/**
 * The `details` payload each action carries — a CLOSED map, keyed by action.
 * This is what stops `details` from becoming a junk drawer (and what enforces
 * SP-07 at compile time).
 */
export interface AuditDetailsByAction {
  project_created: { readonly title: string };
  project_deleted: { readonly title: string };
  status_changed: { readonly from: ProjectStatus; readonly to: ProjectStatus };
  artifact_saved: ArtifactRef;
  /**
   * The approval checkpoint's payload — the artifact version(s) approved: a single
   * `ArtifactRef` (e.g. the PRD) or a whole decomposition (`DecompositionApprovalRef`).
   */
  artifact_approved: ArtifactRef | DecompositionApprovalRef;
  export_downloaded: {
    readonly format: "md" | "zip";
    readonly kind?: ArtifactKind;
    readonly name?: string;
  };
  // reserved/unused (agent-team + build scope removed)
  build_action_approved: BuildActionRef;
  build_action_denied: BuildActionRef;
}

/** The arguments of one audit write: WHO did WHAT, to WHAT. */
export interface RecordAuditInput<A extends AuditAction = AuditAction> {
  /** The project the action happened on. */
  readonly projectId: string;
  /** The ACTOR — the user who performed the action (SP-06: "who"). */
  readonly userId: string;
  /** WHAT they did. */
  readonly action: A;
  /** WHAT it was acted on. Typed per action; never secrets (SP-07). */
  readonly details?: AuditDetailsByAction[A];
}

/**
 * Anything that can INSERT an audit row: the Prisma client itself, or a
 * transaction client handed down by the operation being audited.
 *
 * Narrowed to the ONE method this module uses. The trail is append-only, so a
 * writer that could also update or delete would overstate what `recordAudit`
 * needs — and `Pick`ing the whole delegate would force every caller to hand over
 * a complete Prisma client. `create` keeps Prisma's exact generated signature, so
 * the `data` payload is still fully type-checked.
 */
export type AuditWriter = {
  readonly audit: Pick<Prisma.TransactionClient["audit"], "create">;
};

/** Keys that must never reach the audit trail (SP-07). */
const SECRET_KEY_RE =
  /(secret|token|password|passwd|credential|api[-_]?key|access[-_]?key|private[-_]?key|authorization|bearer|cookie|session)/i;

/** `details` is metadata, not content — a whole PRD body has no business here. */
const DETAILS_MAX_CHARS = 4_000;
const DETAILS_MAX_DEPTH = 4;

/**
 * SP-07 backstop. Types are erased at runtime, so re-check what actually lands in
 * the JSONB column: no secret-looking key at any depth, and no oversized payload.
 * Throws {@link InvalidAuditError} — loudly, rather than quietly persisting a
 * credential.
 */
function assertDetailsSafe(details: unknown, depth = 0): void {
  if (details === null || typeof details !== "object") {
    return;
  }
  if (depth > DETAILS_MAX_DEPTH) {
    throw new InvalidAuditError("`details` is nested too deeply.");
  }
  for (const [key, value] of Object.entries(
    details as Record<string, unknown>,
  )) {
    if (SECRET_KEY_RE.test(key)) {
      throw new InvalidAuditError(
        `\`details.${key}\` looks like a secret; secrets are never persisted (SP-07).`,
      );
    }
    assertDetailsSafe(value, depth + 1);
  }
}

/**
 * Record ONE append-only audit entry: actor + action + timestamp (+ what was
 * acted on). The `createdAt` timestamp is the DB default — the server clock, not
 * anything a caller can set.
 *
 * Pass `client` to enlist the write in the caller's transaction, so the action and
 * its audit row commit or roll back TOGETHER (see the module docs). Omit it and
 * the row is written standalone through the shared Prisma client.
 *
 * Ownership is NOT re-checked here: every caller has already resolved the project
 * scoped to the acting user (`assertOwnedProject`), and inside a transaction a
 * second lookup would be both redundant and a needless round trip. The reader
 * ({@link listAudit}) is where the ownership gate lives.
 */
export async function recordAudit<A extends AuditAction>(
  input: RecordAuditInput<A>,
  client: AuditWriter = prisma,
): Promise<Audit> {
  const { projectId, userId, action, details } = input;

  if (!isAuditAction(action)) {
    throw new InvalidAuditError(`Unknown audit action \`${String(action)}\`.`);
  }

  let payload: Prisma.InputJsonValue | undefined;
  if (details !== undefined && details !== null) {
    assertDetailsSafe(details);
    const encoded = JSON.stringify(details);
    if (encoded.length > DETAILS_MAX_CHARS) {
      throw new InvalidAuditError(
        `\`details\` must serialize to at most ${DETAILS_MAX_CHARS} characters.`,
      );
    }
    payload = details as unknown as Prisma.InputJsonValue;
  }

  return client.audit.create({
    data: {
      projectId,
      userId,
      action,
      ...(payload === undefined ? {} : { details: payload }),
    },
  });
}

/** Chronological direction of an audit listing. */
export type AuditOrder = "asc" | "desc";

/** Default page size for {@link listAudit}. */
export const AUDIT_PAGE_DEFAULT = 50;
/** Hard cap on a single audit page. */
export const AUDIT_PAGE_MAX = 200;

/** Options for reading a project's trail. */
export interface ListAuditOptions {
  /** Page size, 1…{@link AUDIT_PAGE_MAX}. Defaults to {@link AUDIT_PAGE_DEFAULT}. */
  readonly limit?: number;
  /** The `nextCursor` of the previous page (an audit row id). */
  readonly cursor?: string;
  /** `desc` (newest first, the default) or `asc` (oldest first). */
  readonly order?: AuditOrder;
}

/** One page of a project's audit trail. */
export interface AuditPage {
  readonly entries: Audit[];
  /** Pass back as `cursor` for the next page; `null` when the trail is exhausted. */
  readonly nextCursor: string | null;
}

/**
 * Read ONE PROJECT's audit trail (PROJ-FR-04) — who did what, when.
 *
 * OWNER-SCOPED: the project is resolved with a `where: { id, userId }` predicate
 * FIRST ({@link assertOwnedProject}), so a caller who does not own the project
 * gets `ProjectNotFoundError` -> 404 and never sees another user's trail. This is
 * the same gate artifacts pass through (Acceptance §7 #2).
 *
 * ORDERING: `createdAt` then `id`, NEWEST FIRST by default (`order: "desc"`) —
 * an audit view opens on the most recent activity. Pass `order: "asc"` to read
 * the project's history forwards. `id` is the tiebreaker purely to make the sort
 * TOTAL (two rows written in the same millisecond — e.g. inside one transaction —
 * would otherwise paginate non-deterministically); it is not a time signal.
 * The `@@index([projectId, createdAt])` index serves this query directly.
 */
export async function listAudit(
  userId: string,
  projectId: string,
  options: ListAuditOptions = {},
): Promise<AuditPage> {
  await assertOwnedProject(userId, projectId);

  const order: AuditOrder = options.order ?? "desc";
  const requested = options.limit ?? AUDIT_PAGE_DEFAULT;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new InvalidAuditError("`limit` must be a positive integer.");
  }
  const limit = Math.min(requested, AUDIT_PAGE_MAX);

  // Validate the cursor IN THIS PROJECT before using it: a cursor row from
  // another project (or a stale one) must not silently return page 1, and must
  // not become a way to probe for foreign row ids.
  if (options.cursor !== undefined) {
    const anchor = await prisma.audit.findFirst({
      where: { id: options.cursor, projectId },
      select: { id: true },
    });
    if (!anchor) {
      throw new InvalidAuditError("`cursor` is not an entry of this project.");
    }
  }

  // Over-fetch by one: if the extra row exists there IS a next page.
  const rows = await prisma.audit.findMany({
    where: { projectId },
    orderBy: [{ createdAt: order }, { id: order }],
    take: limit + 1,
    ...(options.cursor === undefined
      ? {}
      : { cursor: { id: options.cursor }, skip: 1 }),
  });

  const entries = rows.slice(0, limit);
  const nextCursor =
    rows.length > limit && entries.length > 0
      ? (entries[entries.length - 1]?.id ?? null)
      : null;

  return { entries, nextCursor };
}
