import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Foundation Key scenario 3 / Acceptance #3 (SP-01) — the server Anthropic key
 * is NEVER emitted into the client bundle.
 *
 * Strategy: build the app with a unique sentinel value as `ANTHROPIC_API_KEY`,
 * then recursively scan every file under `.next/static/**` and assert the
 * sentinel never appears. Because we control the sentinel end-to-end, a leak
 * would be caught deterministically (no reliance on whatever key happens to be
 * configured). A positive control proves the scanner actually reads files.
 *
 * Gating: building is slow, so this is opt-in via RUN_BUILD_TEST (any truthy).
 * CI runs it as a dedicated step; local `npm test` skips it by default.
 */

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const staticDir = join(repoRoot, ".next", "static");

const enabled = Boolean(process.env.RUN_BUILD_TEST);

// A recognisable, unique sentinel that must never reach the browser bundle.
const SENTINEL = `sk-ant-SENTINEL-FoundationDoNotLeak-${Date.now()}`;

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe.skipIf(!enabled)(
  "Foundation §7 #3 — server key not in client bundle",
  () => {
    beforeAll(() => {
      // Build with the sentinel key present in the server env. `next build`
      // inherits this process's env; if any server-only value were inlined into
      // a client chunk, the sentinel would surface under `.next/static`.
      execFileSync("npm", ["run", "build"], {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ANTHROPIC_API_KEY: SENTINEL,
          // env.ts is lazy, but provide a harmless DB URL so nothing throws.
          DATABASE_URL:
            process.env.DATABASE_URL ??
            "postgresql://user:pass@localhost:5432/db",
        },
      });
    }, 600_000);

    it("positive control: the scanner detects a known string in a file", () => {
      const tmp = mkdtempSync(join(tmpdir(), "bundle-scan-"));
      try {
        writeFileSync(join(tmp, "probe.js"), `const x = "${SENTINEL}";`);
        const leaked = walkFiles(tmp).some((f) =>
          readFileSync(f, "utf8").includes(SENTINEL),
        );
        expect(leaked).toBe(true);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("a client bundle was produced under .next/static", () => {
      const files = walkFiles(staticDir);
      expect(files.length).toBeGreaterThan(0);
    });

    it("the ANTHROPIC_API_KEY value never appears in .next/static/**", () => {
      const offenders = walkFiles(staticDir).filter((f) =>
        readFileSync(f, "utf8").includes(SENTINEL),
      );
      expect(offenders).toEqual([]);
    });

    it("no `sk-ant-` secret prefix appears anywhere in .next/static/**", () => {
      const offenders = walkFiles(staticDir).filter((f) =>
        /sk-ant-/.test(readFileSync(f, "utf8")),
      );
      expect(offenders).toEqual([]);
    });
  },
);

afterAll(() => {
  /* build output left in place for inspection; CI discards the workspace. */
});
