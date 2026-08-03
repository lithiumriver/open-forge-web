import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  MARKDOWN_CONTENT_TYPE,
  ZIP_CONTENT_TYPE,
  artifactFilename,
  artifactPath,
  attachmentDisposition,
  exportArtifactMarkdown,
  exportProjectZip,
  projectZipFilename,
  slugifyTitle,
} from "@/lib/projects/export";

/**
 * Projects & State — Phase 2 unit tests: EXPORT SERIALIZATION (PROJ-FR-03,
 * PROJ-US-02, Acceptance §7 #3 "artifacts export as Markdown and as a project
 * zip").
 *
 * The zip assertions do NOT trust the writer: the archive is read BACK with
 * fflate's independent `unzipSync` and its PK magic bytes are checked, so a
 * corrupt archive fails here rather than in a user's unzip tool.
 *
 * `lib/projects/export.ts` is pure serialization — no DB or session — so these
 * run with no mocks at all.
 */

/** Minimal artifact shape the exporter consumes. */
const artifact = (
  kind: "prd" | "vision" | "feature" | "agent",
  name: string,
  body: string,
) => ({ kind, name, body }) as const;

describe("Markdown export — a single artifact (PROJ-FR-03)", () => {
  it("names each kind correctly", () => {
    expect(artifactFilename("prd", "prd")).toBe("PRD.md");
    expect(artifactFilename("vision", "product-vision")).toBe(
      "product-vision.md",
    );
    expect(artifactFilename("feature", "projects-state")).toBe(
      "projects-state.md",
    );
    expect(artifactFilename("agent", "frontend-engineer")).toBe(
      "frontend-engineer.md",
    );
  });

  it("passes the stored body through VERBATIM (byte for byte)", () => {
    const body =
      "# PRD\n\n- item\n\n```ts\nconst x = 1;\n```\n\nUnicode: café ✅\n";
    const file = exportArtifactMarkdown(artifact("prd", "prd", body));

    expect(file.body).toBe(body);
    expect(file.filename).toBe("PRD.md");
    expect(file.contentType).toBe(MARKDOWN_CONTENT_TYPE);
    expect(file.contentType).toContain("text/markdown");
  });

  it("builds a safe attachment Content-Disposition", () => {
    expect(attachmentDisposition("PRD.md")).toBe(
      'attachment; filename="PRD.md"',
    );
  });
});

describe("zip export — the project's docs (Acceptance §7 #3)", () => {
  const artifacts = [
    artifact("prd", "prd", "# PRD\nThe product requirements.\n"),
    artifact("vision", "product-vision", "# Vision\nThe product vision.\n"),
    artifact("feature", "projects-state", "# Feature: Projects & State\n"),
    artifact("feature", "prd-chat", "# Feature: PRD Chat\n"),
    artifact("agent", "frontend-engineer", "# Agent: frontend-engineer\n"),
  ];

  it("produces a VALID zip (PK magic bytes + readable by a zip reader)", () => {
    const zip = exportProjectZip(artifacts);

    // Local file header signature: 0x50 0x4b 0x03 0x04 ("PK\x03\x04").
    expect(Array.from(zip.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(zip.byteLength).toBeGreaterThan(0);

    // Round-trip: a standard reader opens it and finds every entry.
    expect(() => unzipSync(zip)).not.toThrow();
  });

  it("lays the entries out as a repo holds them", () => {
    const unzipped = unzipSync(exportProjectZip(artifacts));

    expect(Object.keys(unzipped).sort()).toEqual(
      [
        "docs/PRD.md",
        "docs/product-vision.md",
        "docs/features/projects-state.md",
        "docs/features/prd-chat.md",
        ".claude/agents/frontend-engineer.md",
      ].sort(),
    );
  });

  it("round-trips every body unchanged", () => {
    const unzipped = unzipSync(exportProjectZip(artifacts));

    for (const a of artifacts) {
      const entry = unzipped[artifactPath(a.kind, a.name)];
      expect(entry, `missing entry for ${a.kind}/${a.name}`).toBeDefined();
      expect(strFromU8(entry!)).toBe(a.body);
    }
  });

  it("preserves UTF-8 content through the archive", () => {
    const body = "# Café ✅\n\n日本語のテキスト\n";
    const zip = exportProjectZip([artifact("prd", "prd", body)]);
    const unzipped = unzipSync(zip);
    expect(strFromU8(unzipped["docs/PRD.md"]!)).toBe(body);
  });

  it("exports an empty project as a valid (empty) zip", () => {
    const zip = exportProjectZip([]);
    expect(unzipSync(zip)).toEqual({});
  });

  it("uses the zip content type", () => {
    expect(ZIP_CONTENT_TYPE).toBe("application/zip");
  });
});

describe("zip filename — derived from the project title", () => {
  it("slugifies the title", () => {
    expect(projectZipFilename("Forge Web")).toBe("forge-web-docs.zip");
    expect(projectZipFilename("My Project!! (v2)")).toBe(
      "my-project-v2-docs.zip",
    );
  });

  it("falls back when a title slugifies to nothing", () => {
    expect(slugifyTitle("!!!")).toBe("project");
    expect(projectZipFilename("日本語")).toBe("project-docs.zip");
  });

  it("keeps the filename header-safe (ASCII, no quotes)", () => {
    const name = projectZipFilename('Weird "quoted" \\ title');
    expect(name).toMatch(/^[a-z0-9-]+\.zip$/);
    expect(attachmentDisposition(name)).not.toContain('\\"');
  });
});
