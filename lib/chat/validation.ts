import { BadRequestError } from "@/lib/api/errors";
import { parseJsonObject, parseProjectId } from "@/lib/projects/validation";

import { parseTurnContent } from "./messages";

/**
 * Request-input validation for `POST /api/chat`.
 *
 * Kept out of `route.ts` (Next.js only permits its own known exports from a route
 * file) and out of the `lib/chat` barrel (it depends on the HTTP error layer, which
 * pulls in Auth.js — the same split `lib/projects/validation.ts` makes). The UUID
 * and JSON-body parsers are reused from the projects layer rather than re-written.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A validated chat request body. */
export interface ChatRequestBody {
  readonly projectId: string;
  readonly content: string;
  /** Idempotency key for retrying a dropped turn (see `lib/chat/messages.ts`). */
  readonly clientTurnId: string | undefined;
}

/**
 * Validate `{ projectId, content, clientTurnId? }`. `content` goes through the
 * chat layer's OWN validator, so a direct library caller gets the same guarantees
 * as an HTTP request.
 */
export async function parseChatBody(req: Request): Promise<ChatRequestBody> {
  const body = (await parseJsonObject(req)) as {
    projectId?: unknown;
    content?: unknown;
    clientTurnId?: unknown;
  };

  if (typeof body.projectId !== "string") {
    throw new BadRequestError("`projectId` must be a string.");
  }
  const projectId = parseProjectId(body.projectId);
  const content = parseTurnContent(body.content);

  let clientTurnId: string | undefined;
  if (body.clientTurnId !== undefined && body.clientTurnId !== null) {
    if (
      typeof body.clientTurnId !== "string" ||
      !UUID_RE.test(body.clientTurnId)
    ) {
      throw new BadRequestError("`clientTurnId` must be a UUID.");
    }
    clientTurnId = body.clientTurnId;
  }

  return { projectId, content, clientTurnId };
}
