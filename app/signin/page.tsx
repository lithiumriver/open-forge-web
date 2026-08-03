import { redirect } from "next/navigation";

import { signIn } from "@/lib/auth";
import { enabledProviders } from "@/lib/auth-providers";
import { getSessionUser } from "@/lib/session";

/**
 * Sign-in screen (Access & Admin, ADMIN-US-01 / ADMIN-FR-01, UI §4).
 *
 * Renders one button per CONFIGURED SSO provider (Google / Microsoft / GitHub /
 * generic OIDC — whichever have env vars set; see `lib/auth-providers.ts`).
 * Unauthenticated users are redirected here by the proxy with a `callbackUrl`;
 * on success the chosen provider's OAuth flow returns them there. Already-
 * authenticated users are bounced straight to their destination so /signin is
 * never a dead end.
 *
 * Secrets never touch the client — every OAuth flow runs entirely through the
 * server action / NextAuth handlers (SP-01).
 */
export const metadata = {
  title: "Sign in · Forge Web",
};

/** Only allow same-origin relative paths as a redirect target (avoid open redirect). */
function safeCallback(raw: string | undefined): string {
  if (raw && raw.startsWith("/") && !raw.startsWith("//")) {
    return raw;
  }
  return "/";
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ callbackUrl?: string }>;
}) {
  const { callbackUrl } = await searchParams;
  const target = safeCallback(callbackUrl);

  // If already signed in, don't show the sign-in screen.
  const user = await getSessionUser();
  if (user) {
    redirect(target);
  }

  const providers = enabledProviders();

  async function signInWithProvider(formData: FormData) {
    "use server";
    const provider = String(formData.get("provider") ?? "");
    // Only sign in with a provider that is actually configured — guards against
    // a crafted POST naming a disabled/unknown provider.
    if (!enabledProviders().some((p) => p.id === provider)) {
      redirect("/signin");
    }
    const to = safeCallback(
      (formData.get("callbackUrl") as string) || undefined,
    );
    await signIn(provider, { redirectTo: to });
  }

  return (
    <section className="signin">
      <div className="signin-card">
        <h1 className="signin-title">Forge Web</h1>
        <p className="signin-lead">
          Turn a product idea into a PRD — and optionally a decomposition —
          powered by Claude.
        </p>
        {providers.length === 0 ? (
          <p className="signin-hint">
            No sign-in providers are configured. Set the environment variables
            for at least one provider (Google, Microsoft, GitHub, or a generic
            OIDC IdP) — see the README.
          </p>
        ) : (
          <>
            <p className="signin-hint">Sign in to continue.</p>
            <div className="signin-providers">
              {providers.map((provider) => (
                <form key={provider.id} action={signInWithProvider}>
                  <input type="hidden" name="provider" value={provider.id} />
                  <input type="hidden" name="callbackUrl" value={target} />
                  <button type="submit" className="btn btn-primary btn-block">
                    Sign in with {provider.label}
                  </button>
                </form>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
