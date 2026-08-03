import type { Metadata } from "next";
import Link from "next/link";

import { signOut } from "@/lib/auth";
import { getSessionUser } from "@/lib/session";
import "./globals.css";

export const metadata: Metadata = {
  title: "Forge Web",
  description:
    "Team-facing web app for the Agent Forge PRD-to-build pipeline, powered by Claude.",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // The app is auth-gated, so the header reflects the current session: an Admin
  // link for admins only, plus the signed-in email and a Sign out control.
  const user = await getSessionUser();

  async function doSignOut() {
    "use server";
    await signOut({ redirectTo: "/signin" });
  }

  return (
    <html lang="en">
      <body>
        <header className="app-header">
          <span className="brand">Forge Web</span>
          <nav aria-label="Primary">
            <Link href="/">Projects</Link>
            {user?.isAdmin ? <Link href="/admin">Admin</Link> : null}
            <Link href="/api/health">Health</Link>
          </nav>
          {user ? (
            <div className="header-user">
              <span className="header-email" title={user.email ?? undefined}>
                {user.email}
              </span>
              <form action={doSignOut}>
                <button type="submit" className="btn btn-small btn-secondary">
                  Sign out
                </button>
              </form>
            </div>
          ) : null}
        </header>
        <main className="app-main">{children}</main>
      </body>
    </html>
  );
}
