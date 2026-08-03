import "server-only";

import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Forge skill-prompt loaders (Foundation Task 3.2).
 *
 * The four Forge skill markdown files are vendored under `./skills/*.md`
 * (copied byte-for-byte from the installed `agent-forge` plugin) and loaded
 * VERBATIM for use as Claude `system` prompts. Byte-stability is the contract:
 * the loader performs NO trimming, normalization, or interpolation, so the
 * prompt-cache prefix stays stable and the pinned prompts never drift
 * (product-vision §12.2 — "avoid prompt drift / cache invalidation").
 */

/** The four Forge skills available as system prompts. */
export const FORGE_SKILL_NAMES = [
  "forge-build-prd",
  "forge-decompose-prd",
  "forge-build-feature-prd",
  "forge-build-agent-team",
] as const;

/** Union of the four valid Forge skill names. */
export type ForgeSkillName = (typeof FORGE_SKILL_NAMES)[number];

/**
 * Absolute path to the vendored skills directory.
 *
 * Anchored on the PROCESS root (`process.cwd()`), not on `import.meta.url`: as of
 * PRD Chat a Route Handler loads a skill (`POST /api/chat` uses `forge-build-prd`
 * as its system prompt), and a route is bundled — webpack rewrites
 * `new URL(..., import.meta.url)` into an asset reference, which fails to build for
 * a directory and would point into `.next/server/…` at runtime even if it did.
 * `process.cwd()` is the project root in dev, under `next start`, and in the
 * standalone server (which runs from the traced bundle root); `next.config.ts`
 * traces `lib/forge/skills/**` into that bundle so the markdown ships with the
 * server. Loading stays byte-verbatim either way.
 */
const SKILLS_DIR = join(process.cwd(), "lib", "forge", "skills");

function isForgeSkillName(name: string): name is ForgeSkillName {
  return (FORGE_SKILL_NAMES as readonly string[]).includes(name);
}

/**
 * Load a Forge skill markdown file verbatim. The returned string is a faithful
 * UTF-8 decode of the on-disk bytes with nothing added or removed — a test can
 * re-encode it and assert byte-identity against the source file.
 *
 * @throws if `name` is not one of the four known Forge skills.
 */
export function loadForgeSkill(name: ForgeSkillName): string {
  if (!isForgeSkillName(name)) {
    throw new Error(
      `Unknown Forge skill "${name}". Expected one of: ${FORGE_SKILL_NAMES.join(", ")}.`,
    );
  }
  return readFileSync(forgeSkillPath(name), "utf8");
}

/** Load all four Forge skills, keyed by name. */
export function loadAllForgeSkills(): Record<ForgeSkillName, string> {
  return FORGE_SKILL_NAMES.reduce(
    (acc, name) => {
      acc[name] = loadForgeSkill(name);
      return acc;
    },
    {} as Record<ForgeSkillName, string>,
  );
}

/** Absolute filesystem path to a vendored skill file (for tooling / tests). */
export function forgeSkillPath(name: ForgeSkillName): string {
  return join(SKILLS_DIR, `${name}.md`);
}
