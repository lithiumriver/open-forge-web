import { describe, expect, it } from "vitest";

/**
 * Access & Admin — admin dashboard UI logic (ADMIN-FR-03 / UI §4, ACC-04).
 *
 * Exercises the pure helpers behind the `LimitControl` client component and the
 * usage table: the exact `{ limit }` value posted to the limit endpoint and the
 * TEXTUAL over-limit indicator (state never encoded by color alone). No DOM
 * environment is required, so the default Node/Vitest suite stays green.
 */
import {
  formatLimit,
  formatRemaining,
  formatTokens,
  limitSavedMessage,
  limitStatusLabel,
  parseLimitInput,
} from "@/components/admin/limit-control-logic";

describe("parseLimitInput — request body building", () => {
  it("treats a blank field as clearing the limit (null)", () => {
    expect(parseLimitInput("")).toEqual({ ok: true, limit: null });
    expect(parseLimitInput("   ")).toEqual({ ok: true, limit: null });
  });

  it("accepts a non-negative integer (matching server validation)", () => {
    expect(parseLimitInput("5000")).toEqual({ ok: true, limit: 5000 });
    expect(parseLimitInput(" 0 ")).toEqual({ ok: true, limit: 0 });
  });

  it("rejects negatives, decimals, and non-numeric input", () => {
    expect(parseLimitInput("-5").ok).toBe(false);
    expect(parseLimitInput("1.5").ok).toBe(false);
    expect(parseLimitInput("abc").ok).toBe(false);
  });
});

describe("limitStatusLabel — non-color textual state (ACC-04)", () => {
  it("says 'Over limit' when a capped user is over", () => {
    expect(limitStatusLabel(1000, true)).toBe("Over limit");
  });

  it("says 'Within limit' when a capped user is under", () => {
    expect(limitStatusLabel(1000, false)).toBe("Within limit");
  });

  it("says 'No limit' when the user is uncapped", () => {
    expect(limitStatusLabel(null, false)).toBe("No limit");
  });
});

describe("display formatters", () => {
  it("formats token counts and limits", () => {
    expect(formatTokens(1500)).toBe("1,500");
    expect(formatLimit(null)).toBe("No limit");
    expect(formatLimit(1000)).toBe("1,000 tokens");
    expect(formatRemaining(null)).toBe("—");
    expect(formatRemaining(250)).toBe("250 tokens");
  });

  it("announces the saved result for aria-live", () => {
    expect(limitSavedMessage(null)).toMatch(/cleared/i);
    expect(limitSavedMessage(5000)).toMatch(/5,000/);
  });
});
