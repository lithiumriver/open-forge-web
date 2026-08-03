import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  FORGE_SKILL_NAMES,
  forgeSkillPath,
  loadAllForgeSkills,
} from "@/lib/forge";

/**
 * Foundation acceptance suite — always-on checks for docs/features/foundation.md
 * §6 (Testing Strategy) and §7 (Acceptance Criteria). These run in every
 * `npm test` invocation with no external services.
 *
 * The two key scenarios that DO require infrastructure are covered by gated
 * integration companions that also run in CI:
 *   - Scenario 1 (migrations apply cleanly against a live DB) ->
 *       tests/foundation-db.integration.test.ts   (RUN_DB_TESTS)
 *   - Scenario 3 (server key never in the client bundle) ->
 *       tests/foundation-bundle.integration.test.ts (RUN_BUILD_TEST)
 *
 * Here we assert the always-runnable half of each: the migration TOOLING is
 * valid (`prisma validate`), the schema honours the Foundation boundary, the
 * Forge skills load verbatim, and no server secret is referenced through a
 * client-exposed (`NEXT_PUBLIC_`) variable in source.
 */

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

describe("Foundation acceptance §7", () => {
  // ── Acceptance #4 / Key scenario 2 ─────────────────────────────────────────
  // "Forge skill markdown loads verbatim through lib/forge and is usable as a
  //  system prompt." Deep loader unit tests live in tests/forge-skills.test.ts;
  //  this frames the byte-stability + usability guarantee as the acceptance gate.
  describe("#4 Forge skills load verbatim and are usable as system prompts", () => {
    const all = loadAllForgeSkills();

    it.each(FORGE_SKILL_NAMES)(
      "%s is byte-identical to its vendored source and non-empty",
      (name) => {
        const loaded = all[name];
        const sourceBytes = readFileSync(forgeSkillPath(name));
        // Re-encode and compare bytes: proves NO trim/normalize/interpolation,
        // so the prompt-cache prefix stays stable (vision §12.2).
        expect(Buffer.from(loaded, "utf8").equals(sourceBytes)).toBe(true);
        expect(loaded.length).toBeGreaterThan(0);
      },
    );

    it.each(FORGE_SKILL_NAMES)(
      "%s is usable as an Anthropic system prompt (non-empty text block)",
      (name) => {
        const skill = all[name];
        expect(typeof skill).toBe("string");
        // Shape it exactly as it would be passed to the Messages API `system`.
        const systemBlock = { type: "text" as const, text: skill };
        expect(systemBlock.text.trim().length).toBeGreaterThan(0);
      },
    );
  });

  // ── Acceptance #2 / Key scenario 1 (always-on half) ────────────────────────
  // The migration TOOLING is valid. Applying against a live DB is proven by the
  // gated Docker/CI companion; `prisma validate` needs no database and always runs.
  describe("#2 migration tooling is valid and honours the Foundation boundary", () => {
    it("`prisma validate` passes (schema + prisma.config wiring are valid)", () => {
      // Throws (non-zero exit) if validation fails; passing == exit 0.
      const out = execFileSync("npx", ["prisma", "validate"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(out).toMatch(/is valid/i);
    });

    it("schema keeps the datasource + generator, and only owning features add their models", () => {
      const schema = readFileSync(
        fileURLToPath(new URL("../prisma/schema.prisma", import.meta.url)),
        "utf8",
      );
      expect(schema).toMatch(/datasource\s+db\s*\{/);
      expect(schema).toMatch(/generator\s+client\s*\{/);

      // Domain tables are added by their OWNING feature AS IT IS BUILT — never
      // up-front by Foundation. So the guard is that the schema declares EXACTLY
      // the models of the features implemented so far, and nothing speculative:
      //   User, Usage        -> Access & Admin  (auth-admin-engineer)
      //   Project, Artifact,
      //   Audit              -> Projects & State (projects-persistence-engineer)
      //   Message            -> PRD Chat         (conversational-flow-engineer)
      // A model appearing here before its feature is built fails this test.
      const declared = [...schema.matchAll(/^model\s+(\w+)\s*\{/gm)].map(
        (m) => m[1],
      );
      expect(declared.sort()).toEqual([
        "Artifact",
        "Audit",
        "Message",
        "Project",
        "Usage",
        "User",
      ]);
    });

    it("migration tooling is wired via prisma.config.ts reading DATABASE_URL", () => {
      const cfg = readFileSync(
        fileURLToPath(new URL("../prisma.config.ts", import.meta.url)),
        "utf8",
      );
      expect(cfg).toMatch(/migrations/);
      expect(cfg).toMatch(/DATABASE_URL/);
    });
  });

  // ── Acceptance #3 / Key scenario 3 (always-on source guard) ────────────────
  // The build-artifact proof (key absent from `.next/static`) is the gated
  // companion; here we statically guard the invariants that make it hold.
  describe("#3 server Anthropic key is server-only in source", () => {
    it("env + Anthropic client modules import `server-only`", () => {
      const envSrc = readFileSync(
        fileURLToPath(new URL("../lib/env.ts", import.meta.url)),
        "utf8",
      );
      const clientSrc = readFileSync(
        fileURLToPath(new URL("../lib/anthropic/client.ts", import.meta.url)),
        "utf8",
      );
      expect(envSrc).toMatch(/import\s+["']server-only["']/);
      expect(clientSrc).toMatch(/import\s+["']server-only["']/);
    });

    it("the key is never exposed through a NEXT_PUBLIC_ variable in source", () => {
      // grep the lib tree for any NEXT_PUBLIC_*ANTHROPIC*/*API_KEY* reference.
      const hits = execFileSync(
        "bash",
        [
          "-c",
          `grep -rnE "NEXT_PUBLIC_[A-Z_]*(ANTHROPIC|API_KEY)" "${repoRoot}lib" || true`,
        ],
        { encoding: "utf8" },
      ).trim();
      expect(hits).toBe("");
    });
  });
});
