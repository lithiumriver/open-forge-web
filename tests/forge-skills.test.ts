import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  FORGE_SKILL_NAMES,
  forgeSkillPath,
  loadAllForgeSkills,
  loadForgeSkill,
  type ForgeSkillName,
} from "@/lib/forge";

describe("forge skill loader", () => {
  it("exposes exactly the four Forge skill names", () => {
    expect([...FORGE_SKILL_NAMES]).toEqual([
      "forge-build-prd",
      "forge-decompose-prd",
      "forge-build-feature-prd",
      "forge-build-agent-team",
    ]);
  });

  it.each(FORGE_SKILL_NAMES)(
    "loads %s byte-identical to the vendored source file",
    (name) => {
      const loaded = loadForgeSkill(name);
      const sourceBytes = readFileSync(forgeSkillPath(name));

      // Re-encode the loader output and compare bytes: proves the loader did
      // NOT trim/normalize/interpolate — the prompt-cache prefix is stable.
      expect(Buffer.from(loaded, "utf8").equals(sourceBytes)).toBe(true);
      expect(loaded.length).toBeGreaterThan(0);
    },
  );

  it("vendored skills match the installed agent-forge plugin (no drift)", () => {
    // Guards against the vendored copy silently diverging from the real skill.
    // Skipped automatically if the plugin isn't present in this environment.
    const pluginRoot = fileURLToPath(
      new URL("../.claude/plugins/agent-forge/skills/", import.meta.url),
    );
    for (const name of FORGE_SKILL_NAMES) {
      const installed = `${pluginRoot}${name}/SKILL.md`;
      if (!existsSync(installed)) {
        continue;
      }
      expect(
        readFileSync(forgeSkillPath(name)).equals(readFileSync(installed)),
      ).toBe(true);
    }
  });

  it("throws on an unknown skill name", () => {
    expect(() => loadForgeSkill("not-a-skill" as ForgeSkillName)).toThrow(
      /Unknown Forge skill/,
    );
  });

  it("loadAllForgeSkills returns all four, each non-empty", () => {
    const all = loadAllForgeSkills();
    expect(Object.keys(all).sort()).toEqual([...FORGE_SKILL_NAMES].sort());
    for (const name of FORGE_SKILL_NAMES) {
      expect(all[name]).toBe(loadForgeSkill(name));
    }
  });
});
