/**
 * The Pipeline — Decompose stage (PIPE-FR-01).
 *
 * Composes the layers that already exist rather than re-implementing them: the
 * Messages client + prompt caching from `lib/anthropic`, the verbatim skill loader
 * from `lib/forge`, versioned artifacts + the audit seam + the state machine from
 * `lib/projects`, the approval gate from `lib/prd` (`assertPrdApproved` is the ENTRY
 * guard the decompose stage calls), the usage limit from `lib/limits`, and metering
 * from `lib/usage`.
 *
 * NOTE: route handlers import `@/lib/projects/validation` (`parseProjectId`) directly,
 * the same convention as `lib/prd`/`lib/chat` — it depends on the HTTP error layer and
 * would make this barrel unimportable from plain Node contexts.
 */

export {
  DecompositionNotFoundError,
  DecomposeNotApprovedError,
  InvalidDecompositionError,
} from "./errors";

// The pure, unit-tested parser (PIPE-FR-01 decompose).
export {
  parseDecomposition,
  slugify,
  type Decomposition,
  type FeatureDoc,
} from "./parse";

// Prompt assembly (the verbatim, prompt-cached forge skill).
export {
  DECOMPOSE_GENERATE_KIND,
  DECOMPOSE_INSTRUCTION,
  DECOMPOSE_SYSTEM_SKILL,
  buildDecompositionRequest,
  decomposeSystemPrompt,
} from "./prompt";

// Streaming generation + persistence (NF-02).
export {
  loadApprovedPrdBody,
  streamDecompositionGeneration,
  type StreamDecompositionInput,
} from "./generate";

// The decompose approval checkpoint + the read side (GET) + the optional guard.
export {
  approveDecomposition,
  assertDecomposeApproved,
  getDecomposeApproval,
  getDecomposition,
  type DecomposeApprovalResult,
  type DecomposeApprovalState,
  type DecompositionView,
} from "./approval";
