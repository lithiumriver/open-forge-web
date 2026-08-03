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
 * response's usage straight through without reshaping. `meterAnthropicUsage` is
 * the thin seam a route handler calls after a Messages request to attribute the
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

/** Options for {@link meterAnthropicUsage}. */
export interface MeterOptions {
  readonly model: string;
  readonly kind?: string | null;
  readonly requestId?: string | null;
}

/**
 * Anything a Messages call site might hand to {@link meterAnthropicUsage}:
 * an already-extracted {@link TokenUsage}, the raw SDK `Usage`, or the full
 * response object (from which `.usage` is read).
 */
export type AnthropicUsageSource =
  | TokenUsage
  | Anthropic.Messages.Usage
  | { readonly usage: Anthropic.Messages.Usage };

function isTokenUsage(source: AnthropicUsageSource): source is TokenUsage {
  return "totalTokens" in source && typeof source.totalTokens === "number";
}

function hasUsageProp(
  source: AnthropicUsageSource,
): source is { readonly usage: Anthropic.Messages.Usage } {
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
export function normalizeUsage(source: AnthropicUsageSource): TokenUsage {
  if (isTokenUsage(source)) {
    return source;
  }
  if (hasUsageProp(source)) {
    return extractUsage(source.usage);
  }
  return extractUsage(source);
}

/**
 * Metering seam for route handlers. Call after an Anthropic Messages request to
 * attribute its token usage to the acting user:
 *
 * ```ts
 * const user = await requireUser();
 * const res = await createMessage(req);
 * await meterAnthropicUsage(user, res, { model: req.model, kind: "chat" });
 * ```
 */
export async function meterAnthropicUsage(
  user: ActingUser,
  source: AnthropicUsageSource,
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
