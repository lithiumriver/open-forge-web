import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

/**
 * Central configuration for how Forge Web talks to Claude.
 *
 * Model, effort, and thinking are exposed as CONFIG here — never hard-coded at
 * individual call sites — so a model bump or effort change happens in one place
 * (product-vision §6; role: "expose model/effort as config, not hard-coded per
 * call site"). Callers may override any field per request via
 * `Partial<ClaudeConfig>`.
 */

/** Claude model IDs, reusing the SDK's own union (kept in sync with the SDK). */
export type ClaudeModel = Anthropic.Messages.Model;

/** Effort levels supported by `output_config.effort` on Opus 4.7 / 4.8. */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * How thinking content is surfaced. `summarized` returns a readable summary of
 * the reasoning; `omitted` streams empty thinking blocks (a signature is still
 * returned for multi-turn continuity).
 */
export type ThinkingDisplay = "summarized" | "omitted";

export interface ThinkingConfig {
  /** When false, adaptive thinking is disabled (`thinking: {type: "disabled"}`). */
  readonly enabled: boolean;
  readonly display: ThinkingDisplay;
}

export interface ClaudeConfig {
  readonly model: ClaudeModel;
  readonly effort: EffortLevel;
  readonly thinking: ThinkingConfig;
  /**
   * Output token ceiling. Non-streaming requests keep this modest to stay under
   * the SDK's HTTP timeout; streaming requests use a larger ceiling
   * (`STREAM_MAX_TOKENS`) because timeouts are not a concern.
   */
  readonly maxTokens: number;
}

/** Default model for all Forge Web Claude calls (product-vision §6 / role). */
export const DEFAULT_MODEL: ClaudeModel = "claude-opus-4-8";

/**
 * Default config for non-streaming Messages calls. `claude-opus-4-8` with
 * adaptive thinking (summarized) and `high` effort — the recommended baseline
 * for intelligence-sensitive work.
 */
export const DEFAULT_CLAUDE_CONFIG: ClaudeConfig = {
  model: DEFAULT_MODEL,
  effort: "high",
  thinking: { enabled: true, display: "summarized" },
  maxTokens: 16_000,
};

/**
 * Larger output ceiling for streaming calls. Opus 4.8 supports up to 128K
 * output tokens; 64K is a generous default that leaves room for thinking + a
 * long completion without risking truncation.
 */
export const STREAM_MAX_TOKENS = 64_000;

/** Merge a partial override onto the default config. */
export function resolveConfig(override?: Partial<ClaudeConfig>): ClaudeConfig {
  if (!override) {
    return DEFAULT_CLAUDE_CONFIG;
  }
  return {
    ...DEFAULT_CLAUDE_CONFIG,
    ...override,
    thinking: { ...DEFAULT_CLAUDE_CONFIG.thinking, ...override.thinking },
  };
}
