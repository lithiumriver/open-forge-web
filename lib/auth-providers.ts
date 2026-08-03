import GitHub from "next-auth/providers/github";
import Google from "next-auth/providers/google";
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id";
import type { Provider } from "next-auth/providers";

import { serverEnv } from "@/lib/env";

/**
 * Selectable SSO providers.
 *
 * A provider is enabled purely by presence of its environment variables — set a
 * provider's client id + secret and it lights up, both in the Auth.js config
 * (`buildProviders`) and on the sign-in screen (`enabledProviders`). Nothing is
 * hardwired, so a deployment picks any combination of Google, Microsoft Entra
 * ID, GitHub, and a generic OIDC IdP (Okta / Auth0 / Keycloak / Authentik / …)
 * at deploy time.
 *
 * This module is edge-safe (no `lib/db`) so `lib/auth.config.ts` can use it.
 */

interface ProviderDef {
  /** Auth.js provider id — used in callback URLs and `signIn(id)`. */
  readonly id: string;
  /** Sign-in button label ("Sign in with {label}"). */
  readonly label: () => string;
  /** True when the required env vars are present. */
  readonly isConfigured: () => boolean;
  /** Construct the Auth.js provider. Only called when `isConfigured()`. */
  readonly create: () => Provider;
}

const DEFINITIONS: readonly ProviderDef[] = [
  {
    id: "google",
    label: () => "Google",
    isConfigured: () =>
      Boolean(serverEnv.AUTH_GOOGLE_ID && serverEnv.AUTH_GOOGLE_SECRET),
    create: () =>
      Google({
        clientId: serverEnv.AUTH_GOOGLE_ID,
        clientSecret: serverEnv.AUTH_GOOGLE_SECRET,
      }),
  },
  {
    id: "microsoft-entra-id",
    label: () => "Microsoft",
    isConfigured: () =>
      Boolean(
        serverEnv.AUTH_MICROSOFT_ENTRA_ID_ID &&
        serverEnv.AUTH_MICROSOFT_ENTRA_ID_SECRET,
      ),
    create: () =>
      MicrosoftEntraID({
        clientId: serverEnv.AUTH_MICROSOFT_ENTRA_ID_ID,
        clientSecret: serverEnv.AUTH_MICROSOFT_ENTRA_ID_SECRET,
        // Issuer optional: set → single-tenant lock; unset → multi-tenant.
        ...(serverEnv.AUTH_MICROSOFT_ENTRA_ID_ISSUER
          ? { issuer: serverEnv.AUTH_MICROSOFT_ENTRA_ID_ISSUER }
          : {}),
      }),
  },
  {
    id: "github",
    label: () => "GitHub",
    isConfigured: () =>
      Boolean(serverEnv.AUTH_GITHUB_ID && serverEnv.AUTH_GITHUB_SECRET),
    create: () =>
      GitHub({
        clientId: serverEnv.AUTH_GITHUB_ID,
        clientSecret: serverEnv.AUTH_GITHUB_SECRET,
      }),
  },
  {
    id: "oidc",
    label: () => serverEnv.AUTH_OIDC_NAME ?? "SSO",
    isConfigured: () =>
      Boolean(
        serverEnv.AUTH_OIDC_ID &&
        serverEnv.AUTH_OIDC_SECRET &&
        serverEnv.AUTH_OIDC_ISSUER,
      ),
    create: () => ({
      id: "oidc",
      name: serverEnv.AUTH_OIDC_NAME ?? "SSO",
      type: "oidc",
      issuer: serverEnv.AUTH_OIDC_ISSUER,
      clientId: serverEnv.AUTH_OIDC_ID,
      clientSecret: serverEnv.AUTH_OIDC_SECRET,
    }),
  },
];

/** A configured provider, projected for the sign-in screen. */
export interface EnabledProvider {
  readonly id: string;
  readonly label: string;
}

/** The providers whose env vars are set — for rendering sign-in buttons. */
export function enabledProviders(): EnabledProvider[] {
  return DEFINITIONS.filter((d) => d.isConfigured()).map((d) => ({
    id: d.id,
    label: d.label(),
  }));
}

/** The Auth.js `providers` array — only configured providers are constructed. */
export function buildProviders(): Provider[] {
  return DEFINITIONS.filter((d) => d.isConfigured()).map((d) => d.create());
}
