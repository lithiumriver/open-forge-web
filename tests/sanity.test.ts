import { describe, expect, it } from "vitest";
import { serverEnv } from "@/lib/env";

// Trivial harness sanity check. Also proves the `@/*` path alias and the
// server-only stub resolve correctly, so acceptance tests can import from
// `@/lib/...` the same way.
describe("harness sanity", () => {
  it("runs the test runner", () => {
    expect(1 + 1).toBe(2);
  });

  it("can import a server-only module via the @ alias", () => {
    expect(typeof serverEnv).toBe("object");
  });
});
