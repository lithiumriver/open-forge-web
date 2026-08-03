import "server-only";

import type { MessageRequest } from "@/lib/anthropic";
import { loadForgeSkill, type ForgeSkillName } from "@/lib/forge";

import { InvalidDecompositionError } from "./errors";

/**
 * Prompt assembly for PRD DECOMPOSITION (PIPE-FR-01).
 *
 * Same contract as the PRD generation turn (`lib/prd/prompt.ts`): the system prompt
 * IS the `forge-decompose-prd` skill, loaded VERBATIM, with the cache breakpoint on
 * it. The volatile part — the approved PRD to decompose — goes in `messages`, AFTER
 * the cached prefix, so the cached prompt prefix stays byte-stable across projects.
 *
 * The skill's own Output Format defines the Product Vision + Feature document shapes;
 * we do not restate it (that would be prompt drift). The instruction only ends the
 * skill's interactive loop (this runs as a single streamed response, not a
 * file-writing tool session) and pins the delimiter the parser keys off.
 */

/** The Forge skill that drives decomposition (PIPE-FR-01). */
export const DECOMPOSE_SYSTEM_SKILL: ForgeSkillName = "forge-decompose-prd";

/** `usage.kind` recorded for a decomposition generation. */
export const DECOMPOSE_GENERATE_KIND = "decompose_generate";

/** The system prompt: the `forge-decompose-prd` markdown, verbatim (byte-identical). */
export function decomposeSystemPrompt(): string {
  return loadForgeSkill(DECOMPOSE_SYSTEM_SKILL);
}

/**
 * The final user turn that ends the skill's interactive decomposition loop and asks
 * for the documents directly. The FORMAT lives in the skill (cached system prompt);
 * this only forbids the clarifying/plan-approval steps (there is no user to answer in
 * a single-response generation) and pins the `<!-- file: … -->` marker the parser
 * uses to recover each feature's slug (`./parse.ts`).
 */
export const DECOMPOSE_INSTRUCTION =
  "Decompose the PRD above now, following the Output Format in your instructions " +
  "exactly. This is an automated, single-response generation: do NOT ask clarifying " +
  "questions, do NOT present a decomposition plan for approval, and do NOT stop for " +
  "feedback — produce the final documents directly.\n\n" +
  "Output ONE Markdown stream containing, in order:\n" +
  "1. the Product Vision document, beginning with a top-level `# Product Vision: <name>` heading;\n" +
  "2. then one document per feature, each beginning with a top-level `# Feature: <name>` heading.\n\n" +
  "Immediately before each document, emit a file-marker line of the exact form " +
  "`<!-- file: docs/product-vision.md -->` (for the vision) or " +
  "`<!-- file: docs/features/<slug>.md -->` (for each feature, where <slug> is the " +
  "lowercase-hyphenated feature name). Separate documents with a `---` rule.\n\n" +
  "Output ONLY the file markers and the documents — no preamble, no closing " +
  "commentary, and do not wrap the output in a code fence.";

/**
 * Build the Messages request that decomposes an APPROVED PRD into a product vision +
 * feature documents: the verbatim, prompt-cached skill as `system`, the PRD body as
 * the user turn, and the final instruction asking for the documents.
 *
 * @throws {@link InvalidDecompositionError} (400) when the PRD body is empty — there
 *   is nothing to decompose.
 */
export function buildDecompositionRequest(prd: string): MessageRequest {
  if (prd.trim().length === 0) {
    throw new InvalidDecompositionError(
      "The approved PRD is empty; there is nothing to decompose.",
    );
  }

  const content =
    "Here is the approved Product Requirements Document to decompose:\n\n" +
    `<prd>\n${prd}\n</prd>\n\n` +
    DECOMPOSE_INSTRUCTION;

  return {
    system: decomposeSystemPrompt(),
    messages: [{ role: "user", content }],
    cacheSystemPrompt: true,
  };
}
