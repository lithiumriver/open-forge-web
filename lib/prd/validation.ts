import { BadRequestError } from "@/lib/api/errors";
import { parseArtifactBody } from "@/lib/projects/validation";

/**
 * Request-input validation for the PRD endpoints.
 *
 * Kept out of `route.ts` (Next.js only permits its own known exports from a route
 * file) and out of the `lib/prd` barrel (it depends on the HTTP error layer, which
 * pulls in Auth.js) — the same split `lib/projects/validation.ts` and
 * `lib/chat/validation.ts` make. The body/JSON parsers are reused from the projects
 * layer rather than re-written.
 */

/** Upper bound on a per-section steer ("make the risks concrete"). */
const INSTRUCTION_MAX = 4_000;

/**
 * Parse a request body as a JSON object, treating an EMPTY body as `{}`.
 *
 * `POST /api/projects/:id/prd/sections/:n` takes an optional `{ instruction }`, so a
 * bodyless POST is legal — `req.json()` would throw on it.
 */
export async function parseOptionalJsonObject(
  req: Request,
): Promise<Record<string, unknown>> {
  const raw = await req.text();
  if (raw.trim().length === 0) {
    return {};
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new BadRequestError("Request body must be valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BadRequestError("Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

/** Validate the `:number` route param of a section: a positive integer. */
export function parseSectionNumber(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new BadRequestError("`section` must be a positive integer.");
  }
  return number;
}

/** Validate an edited PRD body: a non-empty string, bounded (reuses the artifact rule). */
export function parsePrdBody(value: unknown): string {
  const body = parseArtifactBody(value);
  if (body.trim().length === 0) {
    throw new BadRequestError("`body` must not be empty.");
  }
  return body;
}

/** Validate the optional per-section steer. */
export function parseInstruction(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new BadRequestError("`instruction` must be a string.");
  }
  const instruction = value.trim();
  if (instruction.length === 0) {
    return undefined;
  }
  if (instruction.length > INSTRUCTION_MAX) {
    throw new BadRequestError(
      `\`instruction\` must be at most ${INSTRUCTION_MAX} characters.`,
    );
  }
  return instruction;
}
