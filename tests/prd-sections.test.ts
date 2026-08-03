import { describe, expect, it } from "vitest";

import { InvalidPrdError, PrdSectionNotFoundError } from "@/lib/prd/errors";
import {
  PRD_SECTION_COUNT,
  findSection,
  missingSectionNumbers,
  parseSections,
  sectionNumbers,
  spliceSection,
  splitTrailingBreak,
} from "@/lib/prd/sections";

/**
 * PRD section parse/splice (PRD-FR-05, feature Open Q#3 + §6 scenario #3).
 *
 * The load-bearing property: regenerating ONE top-level numbered section leaves every
 * other section BYTE-IDENTICAL. These tests assert that on exact bytes, not on a
 * re-rendered approximation — plus the traps a Markdown parser falls into: fenced code
 * containing `#`, numbered sub-headings (`### 3.1`), and malformed model output.
 */

/** The 21 top-level sections of the Forge PRD format (`lib/forge/skills/forge-build-prd.md`). */
const TITLES = [
  "Overview",
  "Version History",
  "Goals and Non-Goals",
  "User Stories / Personas",
  "Research Findings",
  "Concept",
  "Technical Architecture",
  "Functional Requirements",
  "Non-Functional Requirements",
  "Security and Privacy",
  "Accessibility",
  "User Interface / Interaction Design",
  "System States / Lifecycle",
  "Implementation Phases",
  "Testing Strategy",
  "Analytics / Success Metrics",
  "Acceptance Criteria",
  "Dependencies and Risks",
  "Future Considerations",
  "Open Questions",
  "Glossary",
];

/** A PRD in the shape the skill actually produces: `---` rules, sub-headings, fences. */
function prdSection(n: number): string {
  const title = TITLES[n - 1];
  let body = `Body of section ${n}.`;
  if (n === 3) {
    // Numbered SUB-headings must not split their parent section.
    body +=
      "\n\n### 3.1 Goals\n\n- Ship v1\n\n### 3.2 Non-Goals\n\n- Not multi-tenant";
  }
  if (n === 7) {
    // A fenced block whose content LOOKS like headings.
    body +=
      "\n\n```md\n# Not a heading\n## 1. Not a section either\n```\n\nAnd a shell block:\n\n~~~bash\n# comment, not a heading\necho hi\n~~~";
  }
  return `## ${n}. ${title}\n\n${body}\n`;
}

const PRD =
  "# Forge Web\n\n" +
  Array.from({ length: PRD_SECTION_COUNT }, (_, i) => prdSection(i + 1)).join(
    "\n---\n\n",
  );

describe("parseSections", () => {
  it("finds exactly the 21 top-level numbered sections, in order", () => {
    expect(sectionNumbers(PRD)).toEqual(
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
    expect(missingSectionNumbers(PRD)).toEqual([]);
  });

  it("does NOT treat headings inside fenced code blocks as sections", () => {
    // Section 7 contains "# Not a heading" and "## 1. Not a section either" inside
    // fences. If either were parsed as a heading, section 7 would be split and a
    // bogus section 1 would appear — the count and the numbering prove neither did.
    const seven = findSection(PRD, 7);
    expect(seven).not.toBeNull();
    expect(seven!.text).toContain("## 1. Not a section either");
    expect(seven!.text).toContain("# comment, not a heading");
    expect(sectionNumbers(PRD).filter((n) => n === 1)).toHaveLength(1);
  });

  it("does NOT treat numbered SUB-headings (`### 3.1 Goals`) as sections", () => {
    const three = findSection(PRD, 3)!;
    expect(three.text).toContain("### 3.1 Goals");
    expect(three.text).toContain("### 3.2 Non-Goals");
    // Section 3 still runs all the way to section 4.
    expect(three.end).toBe(findSection(PRD, 4)!.start);
  });

  it("ignores the unnumbered document title (`# Forge Web`)", () => {
    expect(parseSections(PRD)[0].start).toBe(PRD.indexOf("## 1. Overview"));
  });

  it("locates each section by byte range: text === source.slice(start, end)", () => {
    for (const section of parseSections(PRD)) {
      expect(section.text).toBe(PRD.slice(section.start, section.end));
    }
  });

  it("returns [] for a document with no numbered sections", () => {
    expect(parseSections("# Just a title\n\nSome prose.\n")).toEqual([]);
    expect(missingSectionNumbers("no sections here")).toHaveLength(21);
  });
});

describe("splitTrailingBreak", () => {
  it("splits a section's content from the `---` furniture that follows it", () => {
    const { core, tail } = splitTrailingBreak("## 4. X\n\nbody\n\n---\n\n");
    expect(core).toBe("## 4. X\n\nbody\n");
    expect(tail).toBe("\n---\n\n");
    expect(core + tail).toBe("## 4. X\n\nbody\n\n---\n\n");
  });
});

describe("spliceSection — every other section stays BYTE-IDENTICAL (§6 #3)", () => {
  it("replaces only the target section; all others are byte-for-byte unchanged", () => {
    const before = parseSections(PRD);
    const target = before.find((s) => s.number === 5)!;

    const after = spliceSection(
      PRD,
      5,
      "## 5. Research Findings\n\nCompletely new research.",
    );
    const rewritten = parseSections(after);

    expect(rewritten).toHaveLength(21);

    // Every OTHER section: identical bytes.
    for (const original of before) {
      if (original.number === 5) {
        continue;
      }
      const now = rewritten.find((s) => s.number === original.number)!;
      expect(now.text).toBe(original.text);
    }

    // And the raw document outside the target's range is untouched, byte for byte.
    expect(after.slice(0, target.start)).toBe(PRD.slice(0, target.start));
    const suffixLength = PRD.length - target.end;
    expect(after.slice(after.length - suffixLength)).toBe(
      PRD.slice(target.end),
    );

    // The target really did change.
    expect(rewritten.find((s) => s.number === 5)!.text).toContain(
      "Completely new research.",
    );
    expect(after).not.toContain("Body of section 5.");
  });

  it("preserves the `---` separator even when the model omits it", () => {
    const after = spliceSection(PRD, 5, "## 5. Research Findings\n\nNew.");
    expect(after).toContain(
      "## 5. Research Findings\n\nNew.\n\n---\n\n## 6. Concept",
    );
  });

  it("restores the heading when the model returns only the body", () => {
    const after = spliceSection(PRD, 5, "Just the prose, no heading line.");
    const five = findSection(after, 5)!;
    expect(five.heading).toBe("## 5. Research Findings");
    expect(five.text).toContain("Just the prose, no heading line.");
    expect(sectionNumbers(after)).toHaveLength(21);
  });

  it("restores the heading when the model renumbers/renames it", () => {
    const after = spliceSection(PRD, 5, "## 9. Something Else\n\nNew prose.");
    expect(sectionNumbers(after)).toEqual(sectionNumbers(PRD));
    expect(findSection(after, 5)!.heading).toBe("## 5. Research Findings");
    expect(findSection(after, 5)!.text).toContain("New prose.");
  });

  it("strips a code fence the model wrapped the whole section in", () => {
    const after = spliceSection(
      PRD,
      5,
      "```markdown\n## 5. Research Findings\n\nFenced by the model.\n```",
    );
    expect(findSection(after, 5)!.text).toContain("Fenced by the model.");
    expect(after).not.toContain("```markdown");
    expect(sectionNumbers(after)).toHaveLength(21);
  });

  it("keeps a fenced code block that BELONGS to the section", () => {
    const after = spliceSection(
      PRD,
      5,
      "## 5. Research Findings\n\n```ts\n// ## 1. not a heading\nconst x = 1;\n```",
    );
    expect(sectionNumbers(after)).toHaveLength(21);
    expect(findSection(after, 5)!.text).toContain("const x = 1;");
  });

  it("DROPS extra sections a chatty model tacks on (never injects/duplicates)", () => {
    const after = spliceSection(
      PRD,
      5,
      "## 5. Research Findings\n\nMine.\n\n---\n\n## 6. Concept\n\nHIJACKED",
    );
    expect(sectionNumbers(after)).toEqual(sectionNumbers(PRD));
    expect(after).not.toContain("HIJACKED");
    // Section 6 is exactly what it was.
    expect(findSection(after, 6)!.text).toBe(findSection(PRD, 6)!.text);
  });

  it("rewrites the LAST section without disturbing the end of the document", () => {
    const after = spliceSection(PRD, 21, "## 21. Glossary\n\n**PRD** — a doc.");
    expect(sectionNumbers(after)).toHaveLength(21);
    expect(findSection(after, 20)!.text).toBe(findSection(PRD, 20)!.text);
    expect(after.endsWith("\n")).toBe(true);
  });

  it("rewrites the FIRST section without disturbing the document title", () => {
    const after = spliceSection(
      PRD,
      1,
      "## 1. Overview\n\nRewritten overview.",
    );
    expect(after.startsWith("# Forge Web\n\n")).toBe(true);
    expect(findSection(after, 2)!.text).toBe(findSection(PRD, 2)!.text);
  });

  it("404s a section the PRD does not have", () => {
    expect(() => spliceSection(PRD, 42, "## 42. Nope\n\nx")).toThrow(
      PrdSectionNotFoundError,
    );
    expect(() => spliceSection("no sections at all", 1, "x")).toThrow(
      PrdSectionNotFoundError,
    );
  });

  it("400s an empty regeneration (and writes nothing)", () => {
    expect(() => spliceSection(PRD, 5, "   \n\n---\n\n")).toThrow(
      InvalidPrdError,
    );
  });

  it("is idempotent-safe: re-splicing the same text twice yields the same document", () => {
    const once = spliceSection(PRD, 5, "## 5. Research Findings\n\nStable.");
    const twice = spliceSection(once, 5, "## 5. Research Findings\n\nStable.");
    expect(twice).toBe(once);
  });
});
