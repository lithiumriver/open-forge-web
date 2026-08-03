import "server-only";

import { prisma } from "@/lib/db";
import type { ArtifactKind as PrismaArtifactKind } from "@/lib/generated/prisma/enums";
import type { ArtifactModel } from "@/lib/generated/prisma/models/Artifact";

import { recordAudit } from "./audit";
import { InvalidArtifactError } from "./errors";
import { assertOwnedProject } from "./ownership";

/**
 * Versioned artifact persistence (Projects & State, PROJ-FR-01; feature Open
 * Q#2/Q#3).
 *
 * Artifacts are the Markdown documents a project generates: its PRD, product
 * vision, per-feature docs, and agent definitions. Bodies live in a DB TEXT
 * column and the DB is the source of truth (Open Q#1/Q#3).
 *
 * ## Versioning: append-only, prior versions retained (Open Q#2)
 *
 * A *logical* artifact is the triple `(projectId, kind, name)`. Saving NEVER
 * overwrites a body — {@link saveArtifact} inserts a NEW ROW at `version` + 1,
 * so every edit/regeneration stays recoverable via {@link getArtifactHistory} /
 * {@link getArtifactVersion}.
 *
 * Both access paths are a single indexed query:
 *   - **current** — exactly one row per logical artifact has `isCurrent`, so
 *     {@link listArtifacts} is `WHERE projectId = ? AND isCurrent` against
 *     `@@index([projectId, isCurrent])`. No `MAX(version)` subquery or
 *     `DISTINCT ON` on the resume hot path.
 *   - **history** — `WHERE projectId/kind/name ORDER BY version DESC` rides the
 *     `@@unique([projectId, kind, name, version])` index.
 *
 * The flag and the insert are flipped inside ONE transaction, so `isCurrent`
 * cannot drift from `MAX(version)`; the unique constraint is the concurrency
 * guard (two racing saves cannot both claim version N — the loser retries).
 *
 * ## Per-user scoping (Acceptance §7 #2)
 *
 * Artifacts carry no `userId`: ownership is DERIVED from the owning project.
 * Every function here resolves the project through {@link assertOwnedProject},
 * which scopes the lookup to the acting `userId` — so a caller can neither read
 * nor write the artifacts of a project they do not own; it 404s exactly as a
 * missing project would.
 */

/** An artifact row as returned by Prisma (source of truth for the shape). */
export type Artifact = ArtifactModel;

/** The four artifact kinds a project generates. */
export const ARTIFACT_KINDS = ["prd", "vision", "feature", "agent"] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

// Compile-time guard: this union and Prisma's generated enum must stay identical.
type _AssertLocalIsPrisma = ArtifactKind extends PrismaArtifactKind
  ? true
  : never;
type _AssertPrismaIsLocal = PrismaArtifactKind extends ArtifactKind
  ? true
  : never;
const _kindEnumsMatch: [_AssertLocalIsPrisma, _AssertPrismaIsLocal] = [
  true,
  true,
];
void _kindEnumsMatch;

/** True when `value` is one of the four known artifact kinds. */
export function isArtifactKind(value: unknown): value is ArtifactKind {
  return (
    typeof value === "string" &&
    (ARTIFACT_KINDS as readonly string[]).includes(value)
  );
}

/**
 * Kinds a project has AT MOST ONE of. They still go through the same
 * `(kind, name)` addressing as `feature`/`agent` — they just pin `name` to a
 * canonical slug, so every artifact is addressable one uniform way.
 */
const SINGLETON_NAMES: Partial<Record<ArtifactKind, string>> = {
  prd: "prd",
  vision: "product-vision",
};

/** Lowercase kebab slug: `projects-state`, `frontend-engineer`. */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SLUG_MAX = 100;
/** Guard against unbounded TEXT writes; generous for a Markdown document. */
export const ARTIFACT_BODY_MAX = 1_000_000;

/**
 * Resolve the `name` for a (kind, name) pair. Singleton kinds (`prd`, `vision`)
 * always take their canonical slug and may omit `name` entirely; `feature` and
 * `agent` REQUIRE a slug (they are the kinds a project has many of).
 *
 * Throws {@link InvalidArtifactError} (a pure, 400-carrying error) so direct
 * library callers are validated too, not just HTTP requests.
 */
export function canonicalArtifactName(
  kind: ArtifactKind,
  name?: string,
): string {
  const singleton = SINGLETON_NAMES[kind];
  if (singleton) {
    // Accept the canonical slug or nothing; reject a mismatched one rather than
    // silently writing to a different artifact than the caller asked for.
    if (name !== undefined && name !== singleton) {
      throw new InvalidArtifactError(
        `Artifact kind \`${kind}\` is a singleton; its name must be \`${singleton}\`.`,
      );
    }
    return singleton;
  }
  if (name === undefined || name.length === 0) {
    throw new InvalidArtifactError(
      `Artifact kind \`${kind}\` requires a \`name\` slug.`,
    );
  }
  if (name.length > SLUG_MAX || !SLUG_RE.test(name)) {
    throw new InvalidArtifactError(
      "`name` must be a lowercase kebab-case slug (e.g. `projects-state`).",
    );
  }
  return name;
}

/**
 * The ownership gate every artifact operation passes through. It now lives in
 * `./ownership` so the audit seam can share it without making `artifacts.ts` and
 * `audit.ts` circular (this module records `artifact_saved` through `audit.ts`);
 * re-exported here so existing callers keep importing it from where they always did.
 */
export { assertOwnedProject };

/** Artifact metadata without the (potentially large) body — for history lists. */
export type ArtifactSummary = Omit<Artifact, "body">;

const SUMMARY_SELECT = {
  id: true,
  projectId: true,
  kind: true,
  name: true,
  version: true,
  isCurrent: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** Postgres unique-constraint violation, surfaced by Prisma as `P2002`. */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2002"
  );
}

/** Bounded retries for the (rare) concurrent-save race on the same artifact. */
const SAVE_ATTEMPTS = 3;

/**
 * Save a NEW VERSION of an artifact (PROJ-FR-01). The prior version is retained,
 * never overwritten: this inserts a fresh row at `version` + 1 and moves the
 * `isCurrent` pointer onto it, atomically.
 *
 * First save yields version 1, the next 2, and so on. Scoped to `userId` —
 * throws `ProjectNotFoundError` for a project the caller does not own.
 *
 * AUDIT (Phase 3, PROJ-FR-04): the save writes an `artifact_saved` entry INSIDE
 * the same transaction as the version insert, so a stored version can never exist
 * without its audit row (nor the row without the version) — including when the
 * concurrency retry below rolls a losing attempt back.
 */
export async function saveArtifact(
  userId: string,
  projectId: string,
  input: { kind: ArtifactKind; name?: string; body: string },
): Promise<Artifact> {
  await assertOwnedProject(userId, projectId);

  const kind = input.kind;
  const name = canonicalArtifactName(kind, input.name);

  if (typeof input.body !== "string") {
    throw new InvalidArtifactError("`body` must be a string.");
  }
  if (input.body.length > ARTIFACT_BODY_MAX) {
    throw new InvalidArtifactError(
      `\`body\` must be at most ${ARTIFACT_BODY_MAX} characters.`,
    );
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        // The current head of this logical artifact's version history.
        const head = await tx.artifact.findFirst({
          where: { projectId, kind, name },
          orderBy: { version: "desc" },
          select: { version: true },
        });
        const version = (head?.version ?? 0) + 1;

        // Demote the previous current version (no-op on the first save). The
        // demote + insert share this transaction, so exactly one row per logical
        // artifact is ever `isCurrent`.
        await tx.artifact.updateMany({
          where: { projectId, kind, name, isCurrent: true },
          data: { isCurrent: false },
        });

        // Racing saves both computing the same `version` collide here on
        // `@@unique([projectId, kind, name, version])` — the loser rolls back
        // (restoring the demoted flag) and retries against the new head.
        const saved = await tx.artifact.create({
          data: {
            projectId,
            kind,
            name,
            body: input.body,
            version,
            isCurrent: true,
          },
        });

        // Same transaction, same fate: if the insert above loses the version race
        // and rolls back, this audit row rolls back with it. The trail records WHAT
        // was saved (kind/name/version) — never the body (SP-07 / size).
        await recordAudit(
          {
            projectId,
            userId,
            action: "artifact_saved",
            details: { kind, name, version },
          },
          tx,
        );

        return saved;
      });
    } catch (err) {
      lastErr = err;
      if (!isUniqueViolation(err)) {
        throw err;
      }
    }
  }
  throw lastErr;
}

/**
 * The CURRENT (newest) version of one logical artifact, or `null` if it has
 * never been saved. Scoped to `userId`.
 */
export async function getCurrentArtifact(
  userId: string,
  projectId: string,
  kind: ArtifactKind,
  name?: string,
): Promise<Artifact | null> {
  await assertOwnedProject(userId, projectId);
  return prisma.artifact.findFirst({
    where: {
      projectId,
      kind,
      name: canonicalArtifactName(kind, name),
      isCurrent: true,
    },
  });
}

/**
 * The current version of EVERY artifact of a project — the resume/export view
 * (one indexed query, no per-artifact `MAX(version)`). Scoped to `userId`.
 */
export async function listArtifacts(
  userId: string,
  projectId: string,
): Promise<Artifact[]> {
  await assertOwnedProject(userId, projectId);
  return prisma.artifact.findMany({
    where: { projectId, isCurrent: true },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });
}

/**
 * Full version history of one logical artifact, newest first — proof that prior
 * versions survive edits/regenerations (Open Q#2).
 *
 * Bodies are OMITTED (a history list of full Markdown documents would be huge);
 * fetch a specific body with {@link getArtifactVersion}. Scoped to `userId`.
 */
export async function getArtifactHistory(
  userId: string,
  projectId: string,
  kind: ArtifactKind,
  name?: string,
): Promise<ArtifactSummary[]> {
  await assertOwnedProject(userId, projectId);
  return prisma.artifact.findMany({
    where: { projectId, kind, name: canonicalArtifactName(kind, name) },
    orderBy: { version: "desc" },
    select: SUMMARY_SELECT,
  });
}

/**
 * One specific version of an artifact, body included — how a prior version is
 * recovered. Returns `null` if that version does not exist. Scoped to `userId`.
 */
export async function getArtifactVersion(
  userId: string,
  projectId: string,
  kind: ArtifactKind,
  version: number,
  name?: string,
): Promise<Artifact | null> {
  await assertOwnedProject(userId, projectId);
  return prisma.artifact.findFirst({
    where: {
      projectId,
      kind,
      name: canonicalArtifactName(kind, name),
      version,
    },
  });
}
