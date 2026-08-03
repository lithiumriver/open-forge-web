import { InvalidPrdError, PrdSectionNotFoundError } from "./errors";

/**
 * PRD section parsing and splicing (PRD-FR-05 — "regenerate a section").
 *
 * This module is PURE: no I/O, no `server-only`, no Prisma, no Anthropic. It is the
 * highest-risk logic in the feature — a bad splice silently corrupts a document the
 * user is about to approve — so it is isolated here and unit-tested directly.
 *
 * ## Granularity: the top-level numbered section (feature Open Q#3)
 *
 * The `forge-build-prd` skill emits 21 top-level numbered sections (`## 1. Overview`
 * … `## 21. Glossary`), each with free-form Markdown beneath it (including `###`
 * sub-headings, tables and fenced code). A "section" here is one of those: from its
 * heading line up to (but excluding) the next top-level numbered heading.
 *
 * ## The byte-intact guarantee (feature §6 scenario #3)
 *
 * {@link spliceSection} NEVER re-renders the document. It computes the target
 * section's exact `[start, end)` byte range in the SOURCE STRING and rebuilds the
 * result as:
 *
 *     source.slice(0, start) + <new section> + <original trailing separator> + source.slice(end)
 *
 * Everything outside `[start, end)` is copied verbatim — so every other section is
 * byte-identical by construction, not by careful re-serialization. The trailing run
 * of blank lines and `---` rules that separated the old section from the next one is
 * ALSO preserved and re-attached, because it is document furniture rather than
 * section content: a model that returns the section without its trailing rule must
 * not silently delete the rule from the document.
 *
 * ## Not everything that starts with `#` is a heading
 *
 * Headings are detected line-by-line with a fenced-code-block state machine, so a
 * shell snippet or a Markdown example inside ``` … ``` (or ~~~ … ~~~) cannot be
 * mistaken for a section boundary. Sub-headings are excluded structurally rather
 * than by heading level alone: `### 3.1 Goals` fails the `<integer>. ` test (the
 * character after `3.` is `1`, not a space), so it can never split section 3.
 */

/** How many top-level sections the Forge PRD format defines (PRD-FR-03). */
export const PRD_SECTION_COUNT = 21;

/** One top-level numbered section of a PRD, located in the source document. */
export interface PrdSection {
  /** The section's number: `## 5. Research Findings` -> 5. */
  readonly number: number;
  /** The heading text after the number: `Research Findings`. */
  readonly title: string;
  /** The heading LINE, verbatim: `## 5. Research Findings`. */
  readonly heading: string;
  /** Heading level (1 for `#`, 2 for `##`). */
  readonly level: number;
  /** Index of the first character of the heading line in the source. */
  readonly start: number;
  /** Index one past the section's last character (start of the next section, or EOF). */
  readonly end: number;
  /** `source.slice(start, end)` — the section, verbatim. */
  readonly text: string;
}

/**
 * A top-level numbered heading: `#` or `##`, then `<integer>.`, then the title.
 *
 * `### 3.1 Goals` does not match (`3.` is followed by `1`, not whitespace), which is
 * what keeps sub-headings from splitting their parent section. Up to three leading
 * spaces are allowed (CommonMark); four or more make it an indented code block, which
 * `^ {0,3}` correctly rejects.
 */
const HEADING_RE = /^ {0,3}(#{1,2})[ \t]+(\d+)\.[ \t]+(\S.*?)[ \t]*$/;

/** An opening or closing code fence: three or more backticks or tildes. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** A thematic break (`---`, `***`, `___`) — a separator, not content. */
const BREAK_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

interface SourceLine {
  readonly text: string;
  /** Index of this line's first character in the source. */
  readonly start: number;
}

/** Split into lines while keeping each line's byte offset (splitting loses them). */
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

/** True for a line that carries no content (blank, or a thematic break). */
function isFurniture(line: string): boolean {
  return line.trim().length === 0 || BREAK_RE.test(line);
}

/**
 * Locate every top-level numbered section, in document order, with byte-exact
 * ranges. Headings inside fenced code blocks are ignored (a `## 1. Example` in a
 * Markdown snippet is not a section), as are `###` sub-headings.
 *
 * A document with no numbered headings yields `[]` — it is not an error here; the
 * callers decide what an unparseable PRD means.
 */
export function parseSections(source: string): PrdSection[] {
  const heads: Omit<PrdSection, "end" | "text">[] = [];
  let fence: { char: string; length: number } | null = null;

  for (const line of scanLines(source)) {
    const fenceMatch = FENCE_RE.exec(line.text);

    if (fence) {
      // Inside a code block: only a matching closing fence (same character, at
      // least as long, no info string) can end it. Nothing else is interpreted.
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
      // A backtick fence's info string may not contain a backtick (CommonMark), so
      // an inline `` `code` `` span never opens a block.
      if (!(marker[0] === "`" && info.includes("`"))) {
        fence = { char: marker[0], length: marker.length };
        continue;
      }
    }

    const heading = HEADING_RE.exec(line.text);
    if (heading) {
      heads.push({
        number: Number(heading[2]),
        title: heading[3],
        heading: line.text,
        level: heading[1].length,
        start: line.start,
      });
    }
  }

  return heads.map((head, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].start : source.length;
    return { ...head, end, text: source.slice(head.start, end) };
  });
}

/** The numbers of the top-level sections present, in document order. */
export function sectionNumbers(source: string): number[] {
  return parseSections(source).map((section) => section.number);
}

/**
 * Which of the expected 1…{@link PRD_SECTION_COUNT} sections a document is missing.
 *
 * Used to report honestly on whether the free-form Markdown PRD shape held (feature
 * Open Q#1: free-form Markdown driven by the skill prompt; structured outputs only
 * if the shape drifts) — an empty array means all 21 sections are present.
 */
export function missingSectionNumbers(
  source: string,
  expected: number = PRD_SECTION_COUNT,
): number[] {
  const present = new Set(sectionNumbers(source));
  const missing: number[] = [];
  for (let n = 1; n <= expected; n += 1) {
    if (!present.has(n)) {
      missing.push(n);
    }
  }
  return missing;
}

/**
 * The FIRST top-level section with this number, or `null` when the document has no
 * such section. (Duplicate numbers are malformed output; the first one wins, and the
 * splice below rewrites exactly that one.)
 */
export function findSection(source: string, number: number): PrdSection | null {
  return parseSections(source).find((s) => s.number === number) ?? null;
}

/** {@link findSection}, but throwing the typed 404 instead of returning `null`. */
export function requireSection(source: string, number: number): PrdSection {
  const section = findSection(source, number);
  if (!section) {
    throw new PrdSectionNotFoundError(number);
  }
  return section;
}

/**
 * Split a section's text into its CONTENT and the trailing document furniture that
 * follows it (blank lines and `---` rules separating it from the next section).
 *
 * `core` keeps the newline that terminates the last content line, so
 * `core + tail === text` exactly.
 */
export function splitTrailingBreak(text: string): {
  core: string;
  tail: string;
} {
  const lines = scanLines(text);
  let last = lines.length - 1;
  while (last >= 0 && isFurniture(lines[last].text)) {
    last -= 1;
  }
  if (last < 0) {
    return { core: "", tail: text };
  }
  const cut = last + 1 < lines.length ? lines[last + 1].start : text.length;
  return { core: text.slice(0, cut), tail: text.slice(cut) };
}

/**
 * Strip a code fence that wraps the WHOLE text (```markdown … ```), which models
 * add unbidden. A document that merely CONTAINS fenced blocks is left alone.
 */
function stripFenceWrapper(text: string): string {
  const trimmed = text.trim();
  const wrapped = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1[ \t]*$/.exec(trimmed);
  return wrapped ? wrapped[2] : text;
}

/**
 * Coerce a model's replacement text into a well-formed section body for `target`.
 *
 * Generation is free-form Markdown (Open Q#1), so the replacement is normalized
 * rather than trusted:
 *
 *  - a whole-document code fence around it is stripped;
 *  - leading/trailing whitespace and trailing `---` rules are dropped (the original
 *    section's own trailing furniture is re-attached by {@link spliceSection});
 *  - if it does NOT begin with a top-level numbered heading, the ORIGINAL heading
 *    line is prepended — the model returned a bare body;
 *  - if it begins with a numbered heading carrying the WRONG number, that heading
 *    line is replaced with the original — the section keeps its identity;
 *  - if it contains MORE top-level sections than the one asked for, everything from
 *    the second heading on is DROPPED. Nothing outside the target section's range is
 *    ever written, so a chatty model cannot inject or duplicate sections.
 *
 * @throws InvalidPrdError when the replacement has no content at all.
 */
export function normalizeSectionReplacement(
  replacement: string,
  target: Pick<PrdSection, "number" | "heading">,
): string {
  const unwrapped = stripFenceWrapper(replacement);
  let core = splitTrailingBreak(unwrapped).core.replace(/^\s+/, "").trimEnd();
  if (core.length === 0) {
    throw new InvalidPrdError("The regenerated section was empty.");
  }

  const sections = parseSections(core);
  const first = sections[0];

  if (first && first.start === 0) {
    // Keep only the first section: never write a second heading into the range.
    if (sections.length > 1) {
      core = core.slice(0, sections[1].start).trimEnd();
    }
    if (first.number !== target.number) {
      // Right content, wrong heading: restore the section's identity.
      const firstLineEnd = core.indexOf("\n");
      core =
        firstLineEnd === -1
          ? target.heading
          : target.heading + core.slice(firstLineEnd);
    }
    return core;
  }

  // No heading at all — the model returned only the body.
  return `${target.heading}\n\n${core}`;
}

/**
 * Replace ONE top-level numbered section, leaving every other byte of the document
 * untouched (feature §6 scenario #3).
 *
 * The result is `before + section + tail + after`, where `before`/`after` are exact
 * slices of the source and `tail` is the original section's trailing separator run.
 * No other section is re-parsed, re-rendered or reformatted.
 *
 * @throws PrdSectionNotFoundError (404) when the document has no section `number`.
 * @throws InvalidPrdError (400) when `replacement` carries no content.
 */
export function spliceSection(
  source: string,
  number: number,
  replacement: string,
): string {
  const section = requireSection(source, number);
  const { core, tail } = splitTrailingBreak(section.text);

  let body = normalizeSectionReplacement(replacement, section);
  // The original content ended with a newline (it always does unless the section is
  // the last line of the file) — keep the document's line structure identical.
  if (core.endsWith("\n")) {
    body += "\n";
  }

  return (
    source.slice(0, section.start) + body + tail + source.slice(section.end)
  );
}
