import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import { extractUsage, type TokenUsage } from "@/lib/anthropic";
import { prisma } from "@/lib/db";
import type { UsageModel } from "@/lib/generated/prisma/models";

/**
 * Persistence for per-call Anthropic token usage (Access & Admin, ADMIN-FR-02).
 *
 * `recordUsage` writes one `usage` row from the exact {@link TokenUsage} shape
 * produced by `lib/anthropic/usage.ts`, so a call site can pass an Anthropic
 * response's usage straight through without reshaping. `meterLlmUsage` is
 * the thin seam a route handler calls after an LLM request to attribute the
 * usage to the acting user (from `requireUser()`).
 */

/** Input to {@link recordUsage} — one metered Anthropic call. */
export interface RecordUsageInput {
  /** Acting user's id (FK -> users.id). */
  readonly userId: string;
  /** Token counts as extracted by `lib/anthropic/usage.ts`. */
  readonly usage: TokenUsage;
  /** Model that produced the call (e.g. a `ClaudeModel`). */
  readonly model: string;
  /** Optional call-type label (e.g. "chat", "artifact"). */
  readonly kind?: string | null;
  /** Optional Anthropic response id for tracing. */
  readonly requestId?: string | null;
}

/**
 * Persist a single usage row. Every numeric field of {@link TokenUsage} is
 * mapped 1:1 into the row (including the nullable `thinkingTokens` and the
 * derived totals) so no reported token is dropped.
 */
export async function recordUsage(
  input: RecordUsageInput,
): Promise<UsageModel> {
  const { userId, usage, model, kind, requestId } = input;
  return prisma.usage.create({
    data: {
      userId,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      thinkingTokens: usage.thinkingTokens,
      totalInputTokens: usage.totalInputTokens,
      totalTokens: usage.totalTokens,
      model,
      kind: kind ?? null,
      requestId: requestId ?? null,
    },
  });
}

/** The minimal acting-user shape the metering seam needs (satisfied by `SessionUser`). */
export type ActingUser = { readonly id: string };

/** Options for {@link meterLlmUsage}. */
export interface MeterOptions {
  readonly model: string;
  readonly kind?: string | null;
  readonly requestId?: string | null;
}

/**
 * Anything a Messages call site might hand to {@link meterLlmUsage}:
 * an already-extracted {@link TokenUsage}, the raw SDK `Usage`, the full
 * Anthropic response object (from which `.usage` is read), or a neutral
 * `{ usage: TokenUsage }` shape (e.g. an `LlmMessage`).
 */
export type LlmUsageSource =
  | TokenUsage
  | Anthropic.Messages.Usage
  | { readonly usage: Anthropic.Messages.Usage }
  | { readonly usage: TokenUsage };

function isTokenUsage(source: LlmUsageSource): source is TokenUsage {
  return "totalTokens" in source && typeof source.totalTokens === "number";
}

function hasUsageProp(
  source: LlmUsageSource,
): source is
  | { readonly usage: Anthropic.Messages.Usage }
  | { readonly usage: TokenUsage } {
  return (
    "usage" in source &&
    typeof (source as { usage?: unknown }).usage === "object" &&
    (source as { usage?: unknown }).usage !== null
  );
}

/**
 * Normalize any usage source into a {@link TokenUsage}, reusing the canonical
 * `extractUsage` for raw SDK shapes so the extraction logic lives in one place.
 */
export function normalizeUsage(source: LlmUsageSource): TokenUsage {
  if (isTokenUsage(source)) {
    return source;
  }
  if (hasUsageProp(source)) {
    return isTokenUsage(source.usage)
      ? source.usage
      : extractUsage(source.usage);
  }
  return extractUsage(source);
}

/**
 * Metering seam for route handlers. Call after an LLM request to
 * attribute its token usage to the acting user:
 *
 * ```ts
 * const user = await requireUser();
 * const res = await createMessage(req);
 * await meterLlmUsage(user, res, { model: req.model, kind: "chat" });
 * ```
 */
export async function meterLlmUsage(
  user: ActingUser,
  source: LlmUsageSource,
  options: MeterOptions,
): Promise<UsageModel> {
  return recordUsage({
    userId: user.id,
    usage: normalizeUsage(source),
    model: options.model,
    kind: options.kind,
    requestId: options.requestId,
  });
}

/** @deprecated use meterLlmUsage. Kept until all call sites migrate. */
export const meterAnthropicUsage = meterLlmUsage;
