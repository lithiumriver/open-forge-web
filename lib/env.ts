import "server-only";

/**
 * Server-only environment configuration for Forge Web.
 *
 * SECURITY (SP-01): `ANTHROPIC_API_KEY` and `DATABASE_URL` are read here and are
 * NEVER exposed to the browser. This module imports `server-only`, so any attempt
 * to import it (directly or transitively) into a Client Component fails at build
 * time. These values must never be referenced through a `NEXT_PUBLIC_` variable.
 *
 * Validation is lazy: accessing a value throws if it is missing, but merely
 * importing this module does not — so builds and tests that never touch a given
 * secret still succeed.
 */

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(
      `Missing required server environment variable: ${name}. ` +
        `See .env.example for the expected configuration.`,
    );
  }
  return value;
}

/** Read an optional variable — returns undefined when unset or empty. */
function optional(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

export const serverEnv = {
  /** Anthropic API key — server-side only, used for all Messages calls. */
  get ANTHROPIC_API_KEY(): string {
    return required("ANTHROPIC_API_KEY");
  },
  /** PostgreSQL connection string used by Prisma. */
  get DATABASE_URL(): string {
    return required("DATABASE_URL");
  },
  /**
   * Optional cost guardrail: the `monthlyTokenLimit` stamped on newly-created
   * users, so the shared company key is bounded by default. Unset = NULL
   * (unlimited until an admin sets a per-user limit). Non-negative integer.
   */
  get DEFAULT_MONTHLY_TOKEN_LIMIT(): number | null {
    const raw = process.env.DEFAULT_MONTHLY_TOKEN_LIMIT;
    if (raw === undefined || raw.trim().length === 0) {
      return null;
    }
    const trimmed = raw.trim();
    const n = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(n) || n < 0 || String(n) !== trimmed) {
      throw new Error(
        "DEFAULT_MONTHLY_TOKEN_LIMIT must be a non-negative integer (or unset).",
      );
    }
    return n;
  },

  // ---------------------------------------------------------------------------
  // Access & Admin (SP-03) — Auth.js v5 secrets. Server-only; NEVER prefixed
  // `NEXT_PUBLIC_`. Auth.js also reads these from the environment directly by
  // its `AUTH_*` naming convention, but the getters below give validated,
  // server-only access and document the contract.
  // ---------------------------------------------------------------------------

  /** Auth.js session-encryption secret (`openssl rand -base64 33`). */
  get AUTH_SECRET(): string {
    return required("AUTH_SECRET");
  },

  // ---------------------------------------------------------------------------
  // SSO providers — ALL OPTIONAL. A provider is enabled only when its client
  // id + secret are set (see `lib/auth-providers.ts`). Configure one or more.
  // ---------------------------------------------------------------------------

  /** Google OAuth — client ID. */
  get AUTH_GOOGLE_ID(): string | undefined {
    return optional("AUTH_GOOGLE_ID");
  },
  /** Google OAuth — client secret. */
  get AUTH_GOOGLE_SECRET(): string | undefined {
    return optional("AUTH_GOOGLE_SECRET");
  },

  /** Microsoft Entra ID — Application (client) ID. */
  get AUTH_MICROSOFT_ENTRA_ID_ID(): string | undefined {
    return optional("AUTH_MICROSOFT_ENTRA_ID_ID");
  },
  /** Microsoft Entra ID — client secret value. */
  get AUTH_MICROSOFT_ENTRA_ID_SECRET(): string | undefined {
    return optional("AUTH_MICROSOFT_ENTRA_ID_SECRET");
  },
  /**
   * Microsoft Entra ID issuer — OPTIONAL. Set it to lock sign-in to a SINGLE
   * tenant: `https://login.microsoftonline.com/<tenant-id>/v2.0` (NO trailing
   * slash — it must match Microsoft's OIDC discovery `issuer` exactly, which has
   * none; a trailing slash fails with "issuer property does not match"). Leave
   * it UNSET for the multi-tenant default (`/common/`, any MS work/school
   * account) — in that case the email-domain allow-list is your access gate.
   */
  get AUTH_MICROSOFT_ENTRA_ID_ISSUER(): string | undefined {
    return optional("AUTH_MICROSOFT_ENTRA_ID_ISSUER");
  },

  /** GitHub OAuth — client ID. */
  get AUTH_GITHUB_ID(): string | undefined {
    return optional("AUTH_GITHUB_ID");
  },
  /** GitHub OAuth — client secret. */
  get AUTH_GITHUB_SECRET(): string | undefined {
    return optional("AUTH_GITHUB_SECRET");
  },

  /**
   * Generic OIDC provider (Okta, Auth0, Keycloak, Authentik, …). Enabled when
   * id + secret + issuer are all set. `AUTH_OIDC_NAME` is the button label.
   */
  get AUTH_OIDC_ID(): string | undefined {
    return optional("AUTH_OIDC_ID");
  },
  get AUTH_OIDC_SECRET(): string | undefined {
    return optional("AUTH_OIDC_SECRET");
  },
  get AUTH_OIDC_ISSUER(): string | undefined {
    return optional("AUTH_OIDC_ISSUER");
  },
  /** Display name for the generic OIDC sign-in button (default: "SSO"). */
  get AUTH_OIDC_NAME(): string | undefined {
    return optional("AUTH_OIDC_NAME");
  },
  /**
   * Company sign-in allow-list — a comma-separated list of email domains
   * (e.g. `acme.com,acme.co.uk`). Defense-in-depth on top of the single-tenant
   * issuer (SP-03). FAIL-CLOSED in production: unset in prod refuses all
   * sign-ins (see `evaluateSignIn`). In dev/test, unset = allow any.
   */
  get AUTH_ALLOWED_EMAIL_DOMAINS(): string[] {
    const raw = process.env.AUTH_ALLOWED_EMAIL_DOMAINS;
    if (raw === undefined || raw.trim().length === 0) {
      return [];
    }
    return raw
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter((d) => d.length > 0);
  },

  // ---------------------------------------------------------------------------
  // LLM Provider Selection — pluggable backend (Anthropic vs OpenAI-compatible)
  // ---------------------------------------------------------------------------

  /**
   * Which LLM backend to use. REQUIRED and always explicit — there is no
   * default. `anthropic` uses the Anthropic Messages API; `openai-compatible`
   * uses any OpenAI `/chat/completions` endpoint (local or cloud).
   */
  get LLM_PROVIDER(): "anthropic" | "openai-compatible" {
    const value = required("LLM_PROVIDER");
    if (value !== "anthropic" && value !== "openai-compatible") {
      throw new Error(
        `LLM_PROVIDER must be "anthropic" or "openai-compatible" (got "${value}").`,
      );
    }
    return value;
  },
  /** Base URL for the OpenAI-compatible endpoint, e.g. http://localhost:11434/v1. */
  get OPENAI_BASE_URL(): string {
    return required("OPENAI_BASE_URL");
  },
  /** API key for the OpenAI-compatible endpoint. A dummy value (e.g. "ollama") is fine for local servers. */
  get OPENAI_API_KEY(): string {
    return required("OPENAI_API_KEY");
  },
  /** Model id served by the OpenAI-compatible endpoint, e.g. "llama3.1:70b". */
  get OPENAI_MODEL(): string {
    return required("OPENAI_MODEL");
  },
} as const;

export type ServerEnv = typeof serverEnv;
