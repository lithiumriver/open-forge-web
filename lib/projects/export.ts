import { strToU8, zipSync } from "fflate";

import type { Artifact, ArtifactKind } from "./artifacts";

/**
 * Artifact export — Markdown and zip (PROJ-FR-03, PROJ-US-02, Acceptance §7 #3).
 *
 * PURE serialization: this module takes artifact rows in and returns bytes out.
 * It touches no database and no session (hence no `server-only`), so the whole
 * of it is unit-testable without a DB — the route handlers do the fetching and
 * per-user scoping, then hand the rows here.
 *
 * ## Zip library: `fflate` (0.8.x)
 *
 * Chosen over `jszip` and `archiver`:
 *   - ZERO runtime dependencies. `jszip` pulls in `pako`, `lie`, `setimmediate`
 *     and `readable-stream`, and has not shipped a release since 2022;
 *     `archiver` is a heavy stream-oriented tree.
 *   - Synchronous `zipSync` -> `Uint8Array` is exactly the shape a Next.js Route
 *     Handler response body wants; no streams to bridge.
 *   - It also READS zips (`unzipSync`), which lets the tests assert validity by
 *     round-tripping the archive rather than trusting the writer.
 *   - It emits standard DEFLATE zips that `unzip`/Finder/Explorer open.
 */

/** Where each artifact kind lands in the exported repo layout. */
const KIND_DIRS: Record<ArtifactKind, string> = {
  // The canonical PRD, uppercase by convention (docs/PRD.md).
  prd: "docs",
  vision: "docs",
  feature: "docs/features",
  // Agent definitions are exported where Claude Code actually reads them, so the
  // zip can be unpacked into a repo and used as-is.
  agent: ".claude/agents",
};

/** Basenames for the singleton kinds, which do not use their slug verbatim. */
const KIND_BASENAMES: Partial<Record<ArtifactKind, string>> = {
  prd: "PRD",
  vision: "product-vision",
};

/** The file name an artifact exports as, e.g. `PRD.md`, `projects-state.md`. */
export function artifactFilename(kind: ArtifactKind, name: string): string {
  return `${KIND_BASENAMES[kind] ?? name}.md`;
}

/**
 * The artifact's path inside the project zip, e.g. `docs/PRD.md`,
 * `docs/features/projects-state.md`, `.claude/agents/frontend-engineer.md`.
 */
export function artifactPath(kind: ArtifactKind, name: string): string {
  return `${KIND_DIRS[kind]}/${artifactFilename(kind, name)}`;
}

/** MIME type for a Markdown download. */
export const MARKDOWN_CONTENT_TYPE = "text/markdown; charset=utf-8";
/** MIME type for a zip download. */
export const ZIP_CONTENT_TYPE = "application/zip";

/** A serialized download: bytes/text plus the headers needed to deliver it. */
export interface ExportedFile {
  readonly filename: string;
  readonly contentType: string;
  readonly body: string;
}

/**
 * Export a SINGLE artifact as Markdown (PROJ-FR-03). The body is passed through
 * VERBATIM — the stored Markdown is what the user gets, byte for byte; only the
 * file name is derived.
 */
export function exportArtifactMarkdown(
  artifact: Pick<Artifact, "kind" | "name" | "body">,
): ExportedFile {
  return {
    filename: artifactFilename(artifact.kind, artifact.name),
    contentType: MARKDOWN_CONTENT_TYPE,
    body: artifact.body,
  };
}

/**
 * Slugify a project title into a filesystem/header-safe ASCII stem. Keeps
 * `Content-Disposition` free of quoting/encoding hazards (a title can be any
 * UTF-8 the user typed).
 */
export function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "project";
}

/** The download name for a project's docs zip, e.g. `forge-web-docs.zip`. */
export function projectZipFilename(title: string): string {
  return `${slugifyTitle(title)}-docs.zip`;
}

/**
 * Export a project's docs as a ZIP (PROJ-FR-03) containing the CURRENT version
 * of each artifact passed in, laid out as a repo would hold them:
 *
 *   docs/PRD.md
 *   docs/product-vision.md
 *   docs/features/<slug>.md
 *   .claude/agents/<slug>.md
 *
 * Returns raw zip bytes (a valid DEFLATE archive standard tools can open).
 * Callers pass the artifacts they are entitled to see — scoping happens upstream.
 */
export function exportProjectZip(
  artifacts: ReadonlyArray<Pick<Artifact, "kind" | "name" | "body">>,
): Uint8Array<ArrayBuffer> {
  const entries: Record<string, Uint8Array> = {};
  for (const artifact of artifacts) {
    entries[artifactPath(artifact.kind, artifact.name)] = strToU8(
      artifact.body,
    );
  }
  // `zipSync` is typed as `Uint8Array<ArrayBufferLike>`, which is NOT assignable
  // to `BodyInit` (a response body cannot be backed by a SharedArrayBuffer).
  // fflate always allocates a plain `ArrayBuffer`, so narrowing here is sound —
  // and it lets the route hand these bytes straight to `NextResponse`.
  return zipSync(entries, { level: 6 }) as Uint8Array<ArrayBuffer>;
}

/**
 * Build a `Content-Disposition: attachment` header value. The filename is
 * already ASCII-safe (slugified / a known basename), so a plain quoted form is
 * sufficient and unambiguous.
 */
export function attachmentDisposition(filename: string): string {
  return `attachment; filename="${filename}"`;
}
