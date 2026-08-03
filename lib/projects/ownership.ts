import "server-only";

import { prisma } from "@/lib/db";

import { ProjectNotFoundError } from "./errors";
import type { Project } from "./repository";

/**
 * The single ownership gate for everything hanging off a project — artifacts
 * (Phase 2) and the audit trail (Phase 3) alike.
 *
 * Extracted into its own module so that BOTH `artifacts.ts` and `audit.ts` can
 * use it while `artifacts.ts` records audit rows through `audit.ts` — importing
 * it from `artifacts.ts` would make those two modules circular. It depends only
 * on `@/lib/db` and the pure error types, so it sits at the bottom of the
 * dependency graph.
 */

/**
 * Load a project scoped to the acting user. Throws {@link ProjectNotFoundError}
 * when the project is missing OR owned by someone else — the two cases are
 * indistinguishable by design, so a foreign project is never leaked
 * (Acceptance §7 #2); both surface as HTTP 404.
 */
export async function assertOwnedProject(
  userId: string,
  projectId: string,
): Promise<Project> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, userId },
  });
  if (!project) {
    throw new ProjectNotFoundError();
  }
  return project;
}
