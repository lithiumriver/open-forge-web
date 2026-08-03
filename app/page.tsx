import Link from "next/link";
import { redirect } from "next/navigation";

import { NewProjectForm } from "@/components/projects/NewProjectForm";
import {
  formatDateTime,
  statusBadgeClass,
  statusLabel,
} from "@/components/projects/project-logic";
import { listProjects } from "@/lib/projects/repository";
import { getSessionUser } from "@/lib/session";

/**
 * Project list (Projects & State, PROJ-FR-01 / UI §4).
 *
 * Server Component: the signed-in user's projects are read DIRECTLY from the
 * server-only repository (`listProjects`, which scopes every row to `userId`) —
 * no self-fetch, so there is no auth-header forwarding to get wrong. This is the
 * same pattern the admin dashboard uses.
 *
 * Each card carries the project's lifecycle status as TEXT inside the badge
 * (ACC-04), and links to the workspace, which restores the last checkpoint.
 */
export const dynamic = "force-dynamic";

export const metadata = {
  title: "Projects · Forge Web",
};

export default async function Home() {
  const user = await getSessionUser();
  if (!user) {
    // Middleware already gates this route; this is the belt-and-braces path.
    redirect("/signin");
  }

  const projects = await listProjects(user.id);

  return (
    <section>
      <h1>Projects</h1>
      <p className="page-lead">
        Every project you have started, with where it currently sits in the
        lifecycle. Open one to resume from its last checkpoint.
      </p>

      <NewProjectForm />

      {projects.length === 0 ? (
        <div className="empty-state" role="status">
          <h2>No projects yet</h2>
          <p>
            Create your first project above — it starts as a draft, ready for
            you to write its PRD.
          </p>
        </div>
      ) : (
        <ul className="project-list">
          {projects.map((project) => (
            <li key={project.id} className="project-card">
              <h2 className="project-card-title">
                <Link href={`/projects/${project.id}`}>{project.title}</Link>
              </h2>
              <p className="project-card-meta">
                <span className="sr-only">Status:</span>
                <span className={statusBadgeClass(project.status)}>
                  {statusLabel(project.status)}
                </span>
                <span className="project-card-updated">
                  Updated{" "}
                  <time dateTime={project.updatedAt.toISOString()}>
                    {formatDateTime(project.updatedAt)}
                  </time>
                </span>
              </p>
              {project.errorMessage ? (
                <p className="project-card-error">
                  <span className="badge badge-over">Needs attention</span>{" "}
                  {project.errorMessage}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
