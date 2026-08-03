import { InvalidDecompositionError } from "./errors";

/**
 * Decomposition parsing (Pipeline Phase 1 — PIPE-FR-01).
 *
 * This module is PURE: no I/O, no `server-only`, no Prisma, no Anthropic. It is the
 * highest-risk logic in the feature — a bad split silently persists the wrong
 * document boundaries — so it is isolated here and unit-tested directly, exactly like
 * `lib/prd/sections.ts`.
 *
 * ## The output format it matches (the `forge-decompose-prd` skill's Output Format)
 *
 * The skill produces one **Product Vision** document (`# Product Vision: <name>`) and
 * one document per **feature** (`# Feature: <name>`), each destined for a file
 * (`docs/product-vision.md`, `docs/features/<slug>.md`). Because this runs as a
 * single streamed response rather than a file-writing tool call, the generation
 * instruction (see `./prompt.ts`) asks the model to emit those documents in order,
 * each preceded by a `<!-- file: <path> -->` marker.
 *
 * ## Two boundary signals, for tolerance (Open Q#1 — free-form Markdown, no
 * structured outputs)
 *
 * A document boundary is detected from EITHER signal, so the parser survives minor
 * drift:
 *   1. a top-level `#` heading whose text is `Product Vision …` (the vision) or
 *      `Feature: …` (a feature) — the skill's own format; the primary signal, and
 *      enough on its own even if the model drops the file markers;
 *   2. the `<!-- file: … -->` marker, used to refine a feature's slug when present.
 *
 * Headings inside fenced code blocks are ignored (a `# Feature: Example` inside a
 * ``` … ``` snippet is not a boundary), the same fenced-code state machine as
 * `lib/prd/sections.ts`.
 *
 * If the parser cannot find a vision AND at least one feature, it throws
 * {@link InvalidDecompositionError} — the caller then persists NOTHING rather than
 * writing a half-parsed decomposition.
 */

/** One parsed feature document. */
export interface FeatureDoc {
  /** Lowercase-kebab slug used as the artifact `name` (unique within a decomposition). */
  readonly slug: string;
  /** The feature's display title (from its `# Feature: <title>` heading). */
  readonly title: string;
  /** The feature document body, verbatim (leading/trailing furniture trimmed). */
  readonly body: string;
}

/** A parsed decomposition: exactly one vision + one or more feature documents. */
export interface Decomposition {
  /** The product-vision document body, verbatim (leading/trailing furniture trimmed). */
  readonly vision: string;
  /** The vision's display title (from its `# Product Vision: <title>` heading). */
  readonly visionTitle: string;
  /** The feature documents, in document order. */
  readonly features: readonly FeatureDoc[];
}

/** A top-level `#` heading (H1 only; `##` and deeper are section headings, not docs). */
const H1_RE = /^ {0,3}#[ \t]+(\S.*?)[ \t]*$/;
/** An opening or closing code fence: three or more backticks or tildes. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A file marker: `<!-- file: docs/features/foo.md -->`. */
const FILE_MARKER_RE = /^ {0,3}<!--\s*file:\s*(\S.*?)\s*-->\s*$/i;
/** A thematic break (`---`, `***`, `___`) — a separator, not content. */
const BREAK_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** The vision heading: `Product Vision`, optionally `: <name>`. */
const VISION_HEADING_RE = /^product vision\b\s*:?\s*(.*)$/i;
/** The feature heading: `Feature: <name>`. */
const FEATURE_HEADING_RE = /^feature\s*:\s*(\S.*?)\s*$/i;

const SLUG_MAX = 100;

interface SourceLine {
  readonly text: string;
  /** Index of this line's first character in the source. */
  readonly start: number;
}

/** Split into lines while keeping each line's byte offset. */
function scanLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  for (;;) {
    const nl = source.indexOf("\n", start);
    if (nl === -1) {
      lines.push({ text: source.slice(start), start });
      return lines;
    }
    lines.push({ text: source.slice(start, nl), start });
    start = nl + 1;
  }
}

/**
 * Lowercase-kebab slug from arbitrary text: `Real-Time Search!` -> `real-time-search`.
 * Returns `""` when nothing slug-worthy remains, so callers can fall back.
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
}

/** The slug carried by a `<!-- file: … -->` path, or `""` if none is usable. */
function slugFromMarkerPath(path: string): string {
  const base = path.split("/").pop() ?? path;
  return slugify(base.replace(/\.md$/i, ""));
}

/** Kind of a detected document boundary. */
type DocKind = "vision" | "feature";

interface Boundary {
  readonly kind: DocKind;
  readonly title: string;
  /** Byte offset of the heading line in the source. */
  readonly start: number;
  /** The `<!-- file: … -->` path seen immediately before this heading, if any. */
  readonly markerPath: string | null;
}

/** Trim leading/trailing document furniture (blank lines, `---` rules, file markers). */
function trimFurniture(body: string): string {
  const lines = scanLines(body);
  const isFurniture = (t: string): boolean =>
    t.trim().length === 0 || BREAK_RE.test(t) || FILE_MARKER_RE.test(t);

  let first = 0;
  while (first < lines.length && isFurniture(lines[first].text)) {
    first += 1;
  }
  let last = lines.length - 1;
  while (last >= first && isFurniture(lines[last].text)) {
    last -= 1;
  }
  if (last < first) {
    return "";
  }
  const start = lines[first].start;
  const end = last + 1 < lines.length ? lines[last + 1].start : body.length;
  return body.slice(start, end).replace(/\s+$/, "");
}

/**
 * Locate every document boundary (vision / feature headings), fenced-code aware.
 * A file marker on a preceding line is attached to the next heading.
 */
function findBoundaries(source: string): Boundary[] {
  const boundaries: Boundary[] = [];
  let fence: { char: string; length: number } | null = null;
  let pendingMarker: string | null = null;

  for (const line of scanLines(source)) {
    const fenceMatch = FENCE_RE.exec(line.text);

    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence.char &&
        fenceMatch[1].length >= fence.length &&
        fenceMatch[2].trim().length === 0
      ) {
        fence = null;
      }
      continue;
    }

    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2];
      if (!(marker[0] === "`" && info.includes("`"))) {
        fence = { char: marker[0], length: marker.length };
        continue;
      }
    }

    const fileMarker = FILE_MARKER_RE.exec(line.text);
    if (fileMarker) {
      pendingMarker = fileMarker[1];
      continue;
    }

    const heading = H1_RE.exec(line.text);
    if (!heading) {
      continue;
    }

    const headingText = heading[1];
    const vision = VISION_HEADING_RE.exec(headingText);
    const feature = FEATURE_HEADING_RE.exec(headingText);
    if (vision) {
      boundaries.push({
        kind: "vision",
        title: vision[1].trim() || "Product Vision",
        start: line.start,
        markerPath: pendingMarker,
      });
      pendingMarker = null;
    } else if (feature) {
      boundaries.push({
        kind: "feature",
        title: feature[1].trim(),
        start: line.start,
        markerPath: pendingMarker,
      });
      pendingMarker = null;
    }
    // A non-document H1 (e.g. the model's own title) leaves any pending marker in
    // place for the next real boundary.
  }

  return boundaries;
}

/**
 * Parse a streamed decomposition into its product vision and feature documents.
 *
 * @throws {@link InvalidDecompositionError} when the output does not contain a
 *   product-vision document and at least one feature document — so the caller
 *   persists nothing rather than a half-parsed result.
 */
export function parseDecomposition(source: string): Decomposition {
  const boundaries = findBoundaries(source);

  if (boundaries.length === 0) {
    throw new InvalidDecompositionError(
      "The decomposition output contained no `# Product Vision:` or `# Feature:` documents.",
    );
  }

  const visionIdx = boundaries.findIndex((b) => b.kind === "vision");
  if (visionIdx === -1) {
    throw new InvalidDecompositionError(
      "The decomposition output had no `# Product Vision:` document.",
    );
  }

  const bodyOf = (i: number): string => {
    const end =
      i + 1 < boundaries.length ? boundaries[i + 1].start : source.length;
    return trimFurniture(source.slice(boundaries[i].start, end));
  };

  const visionBody = bodyOf(visionIdx);
  if (visionBody.length === 0) {
    throw new InvalidDecompositionError(
      "The product-vision document was empty.",
    );
  }

  const usedSlugs = new Set<string>();
  const features: FeatureDoc[] = [];

  boundaries.forEach((boundary, i) => {
    if (boundary.kind !== "feature") {
      return;
    }
    const body = bodyOf(i);
    if (body.length === 0) {
      return; // an empty feature doc contributes nothing; skip it
    }

    // Slug: prefer the file marker's basename, else the feature title.
    let base =
      (boundary.markerPath && slugFromMarkerPath(boundary.markerPath)) ||
      slugify(boundary.title);
    if (base.length === 0) {
      base = `feature-${features.length + 1}`;
    }
    // Ensure uniqueness within this decomposition.
    let slug = base;
    for (let n = 2; usedSlugs.has(slug); n += 1) {
      slug = `${base}-${n}`.slice(0, SLUG_MAX).replace(/-+$/g, "");
    }
    usedSlugs.add(slug);

    features.push({ slug, title: boundary.title || slug, body });
  });

  if (features.length === 0) {
    throw new InvalidDecompositionError(
      "The decomposition output had no `# Feature:` documents.",
    );
  }

  return {
    vision: visionBody,
    visionTitle: boundaries[visionIdx].title,
    features,
  };
}
