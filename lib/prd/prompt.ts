import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import type { MessageRequest } from "@/lib/anthropic";
import type { ChatTurn } from "@/lib/chat";
import { toMessageParams } from "@/lib/chat";
import { loadForgeSkill, type ForgeSkillName } from "@/lib/forge";

import { InvalidPrdError } from "./errors";
import type { PrdSection } from "./sections";

/**
 * Prompt assembly for PRD GENERATION and SECTION REGENERATION (PRD-FR-03/05).
 *
 * Same contract as the chat turn (`lib/chat/prompt.ts`): the system prompt IS the
 * `forge-build-prd` skill, loaded VERBATIM, with the cache breakpoint on it. The
 * clarifying loop, the full generation and every section regeneration therefore share
 * ONE byte-identical cached prefix — the whole point of loading the skill verbatim.
 *
 * Everything volatile goes in `messages`, AFTER the cached prefix:
 *  - generation: the project's persisted thread + a final instruction to emit the PRD;
 *  - regeneration: the current PRD + the target section (the PRD is the volatile part,
 *    so it must NOT be appended to `system`, which would invalidate the cache for
 *    every project on every save).
 *
 * The skill's own Output Format section defines the 21 sections; we do not restate it
 * (that would be prompt drift) — we just tell the model to produce the document now.
 */

/** The Forge skill that drives PRD generation (PRD-FR-02/03). */
export const PRD_SYSTEM_SKILL: ForgeSkillName = "forge-build-prd";

/** `usage.kind` recorded for a full-PRD generation. */
export const PRD_GENERATE_KIND = "prd_generate";

/** `usage.kind` recorded for a single-section regeneration. */
export const PRD_SECTION_KIND = "prd_section";

/** The system prompt: the `forge-build-prd` markdown, verbatim (byte-identical). */
export function prdSystemPrompt(): string {
  return loadForgeSkill(PRD_SYSTEM_SKILL);
}

/**
 * The final user turn that ends the clarifying loop and asks for the document.
 * Deliberately terse: the FORMAT lives in the skill (cached system prompt), so
 * restating it here would both duplicate and risk contradicting it.
 */
export const GENERATE_INSTRUCTION =
  "The clarifying conversation above is complete. Write the full Product " +
  "Requirements Document now, following the Output Format in your instructions " +
  "exactly: every top-level numbered section, in order, as one Markdown document.\n\n" +
  "Output ONLY the Markdown document — no preamble, no closing commentary, and do " +
  "not wrap it in a code fence.";

/**
 * Merge consecutive same-role messages and drop any leading assistant turn.
 *
 * The persisted thread is normally strictly alternating, but it need not be: a turn
 * whose generation failed leaves a user turn with no assistant answer, so a retry can
 * produce `user, user`. Appending our generation instruction can do the same. This
 * keeps the `messages` array well-formed (first turn `user`, roles alternating) no
 * matter what the thread looks like.
 */
export function coalesceMessages(
  messages: readonly Anthropic.Messages.MessageParam[],
): Anthropic.Messages.MessageParam[] {
  const merged: Anthropic.Messages.MessageParam[] = [];
  for (const message of messages) {
    if (merged.length === 0 && message.role !== "user") {
      continue; // the conversation must open with a user turn
    }
    const last = merged[merged.length - 1];
    if (
      last &&
      last.role === message.role &&
      typeof last.content === "string" &&
      typeof message.content === "string"
    ) {
      merged[merged.length - 1] = {
        role: last.role,
        content: `${last.content}\n\n${message.content}`,
      };
      continue;
    }
    merged.push(message);
  }
  return merged;
}

/**
 * Build the Messages request that generates the WHOLE PRD from the clarifying
 * conversation: the verbatim, prompt-cached skill as `system`, the project's thread
 * as `messages`, and a final user turn asking for the document.
 *
 * @throws InvalidPrdError (400) when the thread has nothing to build a PRD from.
 */
export function buildPrdGenerationRequest(
  history: readonly ChatTurn[],
): MessageRequest {
  const conversation = toMessageParams(history);
  if (!conversation.some((message) => message.role === "user")) {
    throw new InvalidPrdError(
      "Describe your idea in the chat before generating the PRD.",
    );
  }

  return {
    system: prdSystemPrompt(),
    messages: coalesceMessages([
      ...conversation,
      { role: "user", content: GENERATE_INSTRUCTION },
    ]),
    cacheSystemPrompt: true,
  };
}

/** Input to {@link buildSectionRegenerateRequest}. */
export interface SectionRegenerateInput {
  /** The CURRENT PRD, in full — the model rewrites one section in its context. */
  readonly prd: string;
  /** The section to rewrite (already located in `prd`). */
  readonly section: PrdSection;
  /** Optional user steer ("make the risks concrete", "add a rollback plan"). */
  readonly instruction?: string | undefined;
}

/**
 * Build the Messages request that regenerates ONE top-level section (PRD-FR-05).
 *
 * The model is given the whole PRD for context but asked for only the replacement
 * section; `lib/prd/sections.ts` then splices that back in, so every other section
 * stays byte-intact regardless of what the model returns (§6 scenario #3).
 */
export function buildSectionRegenerateRequest(
  input: SectionRegenerateInput,
): MessageRequest {
  const { prd, section, instruction } = input;

  const steer = instruction?.trim()
    ? `\n\nThe user asks for this specifically: ${instruction.trim()}`
    : "";

  const content =
    "Here is the current PRD for this project:\n\n" +
    `<prd>\n${prd}\n</prd>\n\n` +
    `Rewrite section ${section.number} ("${section.title}") of that PRD — keeping it ` +
    "consistent with the rest of the document, which is unchanged." +
    steer +
    "\n\nOutput ONLY the replacement section: start with its " +
    `\`${section.heading.trim()}\` heading line and give the section's full content. ` +
    "Do not restate any other section, do not add a preamble, and do not wrap the " +
    "output in a code fence.";

  return {
    system: prdSystemPrompt(),
    messages: [{ role: "user", content }],
    cacheSystemPrompt: true,
  };
}
