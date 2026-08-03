/**
 * PRD generation, editing, refinement and APPROVAL (PRD Chat Phases 2 & 3).
 *
 * Composes the layers that already exist rather than re-implementing them: the
 * Messages client + prompt caching from `lib/anthropic`, the verbatim skill loader
 * from `lib/forge`, the persisted thread from `lib/chat`, versioned artifacts + the
 * audit seam + the state machine from `lib/projects`, the usage limit from
 * `lib/limits`, and metering from `lib/usage`.
 *
 * NOTE: `./validation` is intentionally NOT re-exported — it depends on the HTTP error
 * layer (`@/lib/api/errors` -> Auth.js), which would make this barrel unimportable
 * from plain Node contexts. Route handlers import it directly (the same convention as
 * `lib/projects` and `lib/chat`).
 */

export {
  InvalidPrdError,
  PrdNotApprovedError,
  PrdNotFoundError,
  PrdSectionNotFoundError,
} from "./errors";

// Phase 3 — the pure, unit-tested section parse/splice (feature §6 scenario #3).
export {
  PRD_SECTION_COUNT,
  findSection,
  missingSectionNumbers,
  normalizeSectionReplacement,
  parseSections,
  requireSection,
  sectionNumbers,
  spliceSection,
  splitTrailingBreak,
  type PrdSection,
} from "./sections";

// Phase 2/3 — prompt assembly (the verbatim, prompt-cached `forge-build-prd` skill).
export {
  GENERATE_INSTRUCTION,
  PRD_GENERATE_KIND,
  PRD_SECTION_KIND,
  PRD_SYSTEM_SKILL,
  buildPrdGenerationRequest,
  buildSectionRegenerateRequest,
  coalesceMessages,
  prdSystemPrompt,
  type SectionRegenerateInput,
} from "./prompt";

// Phase 2/3 — streaming generation + section regeneration (NF-02).
export {
  loadPrdConversation,
  resolveSectionTarget,
  streamPrdGeneration,
  streamPrdSectionRegeneration,
  type SectionRegenerationTarget,
  type StreamPrdGenerationInput,
  type StreamSectionRegenerationInput,
} from "./generate";

// Phase 3 — THE GATE (PRD-FR-06 / AP-01). `assertPrdApproved` is the guard the
// Pipeline's entry point MUST call: it is what keeps decompose/agent-team locked
// until the user has approved the CURRENT PRD.
export {
  approvePrd,
  assertPrdApproved,
  getPrdApproval,
  type PrdApprovalResult,
  type PrdApprovalState,
} from "./approval";
