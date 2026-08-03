import "server-only";

import type { MessageRequest } from "@/lib/anthropic";
import { loadForgeSkill, type ForgeSkillName } from "@/lib/forge";

import type { ChatTurn } from "./messages";
import { toMessageParams } from "./messages";

/**
 * Prompt assembly for the PRD chat turn (PRD-FR-02).
 *
 * The system prompt IS the `forge-build-prd` skill markdown — loaded VERBATIM via
 * `lib/forge` (a faithful decode of the on-disk bytes: no trimming, no
 * interpolation, no wrapper text). Two things depend on that byte-stability:
 *
 *  - **Prompt caching.** `cacheSystemPrompt` puts a `cache_control` breakpoint on
 *    the system prompt, so the (large, stable) skill prefix is cached and re-read
 *    on every subsequent turn instead of being re-processed at full price. A single
 *    edited byte anywhere in that prefix would invalidate the cache for every turn
 *    of every project — which is exactly why nothing is ever appended to or
 *    templated into it here.
 *  - **No skill drift.** The clarifying-question loop is driven by the skill's OWN
 *    stopping heuristic (feature Open Q#2): we do not impose a question quota, a
 *    turn budget, or any extra instructions of our own. We hand Claude the skill and
 *    the conversation so far, and let the skill decide when it has enough context to
 *    generate the PRD.
 *
 * Everything volatile (the conversation) therefore lives in `messages`, AFTER the
 * cached prefix — the placement prompt caching requires.
 */

/** The Forge skill that drives the PRD conversation (PRD-FR-02). */
export const CHAT_SYSTEM_SKILL: ForgeSkillName = "forge-build-prd";

/** `kind` label recorded on every metered chat call (`usage.kind`). */
export const CHAT_USAGE_KIND = "chat";

/**
 * The chat system prompt: the `forge-build-prd` markdown, verbatim. Byte-identical
 * to the vendored skill file — a test asserts exactly that.
 */
export function chatSystemPrompt(): string {
  return loadForgeSkill(CHAT_SYSTEM_SKILL);
}

/**
 * Build the Messages request for one chat turn: the verbatim skill as a
 * prompt-cached `system`, and the project's persisted thread (complete turns only,
 * chronological, ending with the new user turn) as `messages`.
 */
export function buildChatRequest(history: readonly ChatTurn[]): MessageRequest {
  return {
    system: chatSystemPrompt(),
    messages: toMessageParams(history),
    // Cache the stable prefix (the client puts `cache_control` on the system
    // block). Explicit rather than relying on the default, because the whole point
    // of loading the skill verbatim is that this prefix caches.
    cacheSystemPrompt: true,
  };
}
