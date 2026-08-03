/**
 * Projects & State — persistence surface (PROJ-FR-01/02).
 *
 * Later phases (artifacts, resume, export, audit) and every route handler go
 * through here rather than calling Prisma directly.
 *
 * NOTE: `./validation` is intentionally NOT re-exported. It depends on the HTTP
 * error layer (`@/lib/api/errors` -> Auth.js), which would make this barrel
 * unimportable from plain Node contexts (integration tests, scripts, workers).
 * Route handlers import `@/lib/projects/validation` directly.
 */

export {
  PROJECT_STATUSES,
  TRANSITIONS,
  IllegalTransitionError,
  assertTransition,
  canTransition,
  isProjectStatus,
  type ProjectStatus,
} from "./state-machine";

export {
  InvalidArtifactError,
  InvalidAuditError,
  ProjectNotFoundError,
} from "./errors";

export { assertOwnedProject } from "./ownership";

export {
  createProject,
  listProjects,
  getProject,
  updateProject,
  deleteProject,
  type Project,
} from "./repository";

// Phase 2 — versioned artifacts (PROJ-FR-01, Open Q#2).
export {
  ARTIFACT_BODY_MAX,
  ARTIFACT_KINDS,
  canonicalArtifactName,
  getArtifactHistory,
  getArtifactVersion,
  getCurrentArtifact,
  isArtifactKind,
  listArtifacts,
  saveArtifact,
  type Artifact,
  type ArtifactKind,
  type ArtifactSummary,
} from "./artifacts";

// Phase 2 — resume from the last checkpoint (PROJ-FR-02).
export { resumeProject, type ProjectCheckpoint } from "./resume";

// Phase 2 — Markdown / zip export (PROJ-FR-03).
export {
  MARKDOWN_CONTENT_TYPE,
  ZIP_CONTENT_TYPE,
  artifactFilename,
  artifactPath,
  attachmentDisposition,
  exportArtifactMarkdown,
  exportProjectZip,
  projectZipFilename,
  slugifyTitle,
  type ExportedFile,
} from "./export";

// Phase 3 — the append-only audit seam (PROJ-FR-04, SP-06). Approvals and
// significant actions are recorded through `recordAudit`; `listAudit` is the
// per-project trail behind GET /api/projects/:id/audit.
export {
  AUDIT_ACTIONS,
  AUDIT_PAGE_DEFAULT,
  AUDIT_PAGE_MAX,
  isAuditAction,
  listAudit,
  recordAudit,
  type Audit,
  type AuditAction,
  type AuditDetailsByAction,
  type AuditOrder,
  type AuditPage,
  type AuditWriter,
  type ArtifactRef,
  type BuildActionRef,
  type ListAuditOptions,
  type RecordAuditInput,
} from "./audit";
