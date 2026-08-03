import "server-only";

import { prisma } from "@/lib/db";
import type { ProjectStatus as PrismaProjectStatus } from "@/lib/generated/prisma/enums";
import type { ProjectModel } from "@/lib/generated/prisma/models/Project";

import { recordAudit } from "./audit";
import { ProjectNotFoundError } from "./errors";
import { type ProjectStatus, assertTransition } from "./state-machine";

/**
 * Per-user data access for projects (Projects & State, PROJ-FR-01).
 *
 * This is the shared persistence surface that later phases (artifacts, resume,
 * export, audit) and the API routes build on — Prisma is never called inline in
 * a route handler. EVERY read/write is scoped to the owning `userId`; a project
 * that exists but belongs to another user is treated as absent (never leaked).
 *
 * Status changes are routed through the state machine (state-machine.ts), the
 * single source of truth for legal transitions.
 */

/** A project row as returned by Prisma (source of truth for the shape/types). */
export type Project = ProjectModel;

// Compile-time guard: the state-machine's status union and Prisma's generated
// enum must stay identical. If the schema enum and state-machine drift, one of
// these assignments fails to type-check.
type _AssertLocalIsPrisma = ProjectStatus extends PrismaProjectStatus
  ? true
  : never;
type _AssertPrismaIsLocal = PrismaProjectStatus extends ProjectStatus
  ? true
  : never;
const _statusEnumsMatch: [_AssertLocalIsPrisma, _AssertPrismaIsLocal] = [
  true,
  true,
];
void _statusEnumsMatch;

/**
 * Create a new project for `userId`, starting in `draft`.
 *
 * The project row and its `project_created` audit entry (PROJ-FR-04) are written
 * in ONE transaction, so a project can never exist without the entry that says who
 * created it and when.
 */
export async function createProject(input: {
  userId: string;
  title: string;
}): Promise<Project> {
  return prisma.$transaction(async (tx) => {
    const project = await tx.project.create({
      data: {
        userId: input.userId,
        title: input.title,
        // `status` defaults to `draft` at the schema level; set explicitly for
        // clarity and to keep the state machine's start state authoritative.
        status: "draft",
      },
    });

    await recordAudit(
      {
        projectId: project.id,
        userId: input.userId,
        action: "project_created",
        details: { title: project.title },
      },
      tx,
    );

    return project;
  });
}

/** List the acting user's projects, newest-updated first. */
export async function listProjects(userId: string): Promise<Project[]> {
  return prisma.project.findMany({
    where: { userId },
    orderBy: { updatedAt: "desc" },
  });
}

/**
 * Fetch a single project scoped to `userId`. Returns `null` when it does not
 * exist OR is owned by another user — callers translate `null` to a 404 so a
 * foreign project is indistinguishable from a missing one.
 */
export async function getProject(
  userId: string,
  id: string,
): Promise<Project | null> {
  return prisma.project.findFirst({ where: { id, userId } });
}

/**
 * Update a project's title and/or drive a status transition, scoped to
 * `userId`. Throws {@link ProjectNotFoundError} if the project is absent/not
 * owned, and `IllegalTransitionError` (from the state machine) on an illegal
 * status change.
 *
 * On a successful status change the non-terminal `errorMessage` overlay is
 * cleared (Vision §10 — advancing the project resolves the pending error).
 *
 * AUDIT (Phase 3, PROJ-FR-04): a SUCCESSFUL status transition writes a
 * `status_changed` entry (`from` -> `to`) in the SAME transaction as the update —
 * the project's position in the lifecycle and the trail explaining how it got there
 * cannot diverge. An ILLEGAL transition throws before anything is written, so it
 * leaves no row and no entry; a title-only edit is not an auditable action and
 * writes none either.
 */
export async function updateProject(
  userId: string,
  id: string,
  changes: { title?: string; status?: ProjectStatus },
): Promise<Project> {
  const current = await getProject(userId, id);
  if (!current) {
    throw new ProjectNotFoundError();
  }

  const data: { title?: string; status?: ProjectStatus; errorMessage?: null } =
    {};

  if (changes.title !== undefined) {
    data.title = changes.title;
  }

  let transition: { from: ProjectStatus; to: ProjectStatus } | null = null;
  if (changes.status !== undefined && changes.status !== current.status) {
    assertTransition(current.status, changes.status);
    data.status = changes.status;
    data.errorMessage = null;
    transition = { from: current.status, to: changes.status };
  }

  // Nothing to change — return the current row unchanged.
  if (Object.keys(data).length === 0) {
    return current;
  }

  return prisma.$transaction(async (tx) => {
    const project = await tx.project.update({ where: { id }, data });

    if (transition) {
      await recordAudit(
        {
          projectId: id,
          userId,
          action: "status_changed",
          details: transition,
        },
        tx,
      );
    }

    return project;
  });
}

/**
 * Delete the acting user's project. Throws {@link ProjectNotFoundError} if it
 * does not exist or is not owned by `userId` (scoped delete — never touches
 * another user's row).
 *
 * NO AUDIT ENTRY, deliberately. `audit.project_id` is `ON DELETE CASCADE` (the
 * trail lives and dies with its project, exactly like its artifacts), so a
 * `project_deleted` row written here would be deleted by the very statement that
 * provoked it — a write that is guaranteed to leave nothing behind is worse than
 * no write, because it reads as a guarantee it cannot keep. The action's enum
 * value EXISTS (`project_deleted`) so that a future retention model — a separate
 * append-only store, or soft-deleted projects — can record it without a schema
 * change. Until then, a project's deletion is visible by the project's absence.
 */
export async function deleteProject(userId: string, id: string): Promise<void> {
  const { count } = await prisma.project.deleteMany({ where: { id, userId } });
  if (count === 0) {
    throw new ProjectNotFoundError();
  }
}
