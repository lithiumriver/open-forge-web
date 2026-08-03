import { describe, expect, it } from "vitest";

import {
  InvalidDecompositionError,
  parseDecomposition,
  slugify,
} from "@/lib/pipeline";

/**
 * The PURE decomposition parser (PIPE-FR-01). No I/O, no mocks — just the split of a
 * streamed `forge-decompose-prd`-shaped Markdown blob into one product vision + N
 * feature documents, with tolerant boundary detection and a typed error on garbage.
 */

/** A canonical, skill-shaped output: file markers + `# Product Vision:` / `# Feature:`. */
const CANONICAL =
  "<!-- file: docs/product-vision.md -->\n" +
  "# Product Vision: Forge Web\n\n" +
  "## 1. Overview\n\nA PRD assistant.\n\n" +
  "---\n\n" +
  "<!-- file: docs/features/authentication.md -->\n" +
  "# Feature: Authentication\n\n" +
  "## 1. Feature Overview\n\nSign in with Google.\n\n" +
  "---\n\n" +
  "<!-- file: docs/features/real-time-search.md -->\n" +
  "# Feature: Real-Time Search\n\n" +
  "## 1. Feature Overview\n\nSearch as you type.\n";

describe("parseDecomposition — canonical skill output", () => {
  it("splits into exactly one vision + N feature docs with correct slugs/titles/bodies", () => {
    const result = parseDecomposition(CANONICAL);

    expect(result.visionTitle).toBe("Forge Web");
    expect(result.vision).toContain("# Product Vision: Forge Web");
    expect(result.vision).toContain("A PRD assistant.");
    // The vision body stops before the first feature (no bleed).
    expect(result.vision).not.toContain("# Feature:");

    expect(result.features).toHaveLength(2);
    expect(result.features.map((f) => f.slug)).toEqual([
      "authentication",
      "real-time-search",
    ]);
    expect(result.features.map((f) => f.title)).toEqual([
      "Authentication",
      "Real-Time Search",
    ]);

    const [auth, search] = result.features;
    expect(auth.body).toContain("# Feature: Authentication");
    expect(auth.body).toContain("Sign in with Google.");
    expect(auth.body).not.toContain("Real-Time Search");
    expect(search.body).toContain("Search as you type.");
    // Trailing `---` furniture between docs is trimmed off each body.
    expect(auth.body.endsWith("---")).toBe(false);
  });
});

describe("parseDecomposition — tolerant of drift", () => {
  it("works with NO file markers, deriving slugs from the feature titles", () => {
    const noMarkers =
      "# Product Vision: My App\n\nCross-cutting stuff.\n\n---\n\n" +
      "# Feature: User Profile\n\nProfile page.\n\n---\n\n" +
      "# Feature: Billing & Plans\n\nStripe.\n";

    const result = parseDecomposition(noMarkers);

    expect(result.features.map((f) => f.slug)).toEqual([
      "user-profile",
      "billing-plans",
    ]);
    expect(result.features[1].title).toBe("Billing & Plans");
  });

  it("accepts a `# Product Vision` heading without a `: name`", () => {
    const src =
      "# Product Vision\n\nOverview.\n\n---\n\n" +
      "# Feature: Core\n\nThe core.\n";

    const result = parseDecomposition(src);
    expect(result.visionTitle).toBe("Product Vision");
    expect(result.features).toHaveLength(1);
    expect(result.features[0].slug).toBe("core");
  });

  it("prefers the file-marker slug over the title when they differ", () => {
    const src =
      "# Product Vision: X\n\nV.\n\n---\n\n" +
      "<!-- file: docs/features/auth.md -->\n" +
      "# Feature: Authentication and Access\n\nBody.\n";

    const result = parseDecomposition(src);
    expect(result.features[0].slug).toBe("auth"); // from the marker, not "authentication-and-access"
  });

  it("ignores `# Feature:` headings inside fenced code blocks", () => {
    const src =
      "# Product Vision: X\n\nV.\n\n" +
      "```md\n# Feature: Not A Real Feature\n```\n\n---\n\n" +
      "# Feature: Real One\n\nBody.\n";

    const result = parseDecomposition(src);
    expect(result.features).toHaveLength(1);
    expect(result.features[0].title).toBe("Real One");
  });

  it("disambiguates duplicate feature titles into unique slugs", () => {
    const src =
      "# Product Vision: X\n\nV.\n\n---\n\n" +
      "# Feature: Search\n\nOne.\n\n---\n\n" +
      "# Feature: Search\n\nTwo.\n";

    const result = parseDecomposition(src);
    expect(result.features.map((f) => f.slug)).toEqual(["search", "search-2"]);
  });

  it("keeps a thin (heading-only) feature — its heading is content, and separator furniture is trimmed", () => {
    const src =
      "# Product Vision: X\n\nV.\n\n---\n\n" +
      "# Feature: Thin\n\n---\n\n" +
      "# Feature: Real\n\nBody.\n";

    const result = parseDecomposition(src);
    expect(result.features.map((f) => f.title)).toEqual(["Thin", "Real"]);
    // The trailing `---` between docs is trimmed off; the heading is the whole body.
    expect(result.features[0].body).toBe("# Feature: Thin");
  });
});

describe("parseDecomposition — malformed output yields the typed error (no partial persist)", () => {
  it("throws when there is no vision document", () => {
    expect(() =>
      parseDecomposition("# Feature: Lonely\n\nNo vision here.\n"),
    ).toThrow(InvalidDecompositionError);
  });

  it("throws when there are no feature documents", () => {
    expect(() =>
      parseDecomposition("# Product Vision: X\n\nVision only.\n"),
    ).toThrow(InvalidDecompositionError);
  });

  it("throws on empty / heading-less output", () => {
    expect(() => parseDecomposition("")).toThrow(InvalidDecompositionError);
    expect(() =>
      parseDecomposition("Just some prose with no document headings at all.\n"),
    ).toThrow(InvalidDecompositionError);
  });
});

describe("slugify", () => {
  it("lowercases, hyphenates and trims to a valid kebab slug", () => {
    expect(slugify("Real-Time Search!")).toBe("real-time-search");
    expect(slugify("  Billing & Plans  ")).toBe("billing-plans");
    expect(slugify("___")).toBe("");
  });
});
