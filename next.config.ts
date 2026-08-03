import type { NextConfig } from "next";

/**
 * Baseline security headers applied to every response (pre-production hardening).
 *
 * The CSP is a pragmatic baseline for the Next.js App Router: it allows only
 * same-origin resources, with `'unsafe-inline'` for scripts/styles because Next
 * injects inline hydration scripts and styled-jsx without a nonce. `img-src`
 * permits `data:` (some SSO providers inline the profile photo as a data URI)
 * and `https:` as a safe default. A nonce-based
 * strict CSP is a future hardening step. `frame-ancestors 'none'` + `X-Frame-Options: DENY` prevent
 * clickjacking; HSTS is honoured only over HTTPS (harmless otherwise).
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: CSP },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
  },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },

  // Emit a self-contained server bundle for the container image (Dockerfile
  // copies `.next/standalone`). Required for the container-host deploy target
  // that runs long-lived SSE streams without serverless timeouts (NF-02/NF-04).
  output: "standalone",

  // The vendored Forge skill markdown is read at RUNTIME (`lib/forge` loads it
  // verbatim as Claude's system prompt — e.g. `forge-build-prd` for POST /api/chat).
  // It is data, not an import, so Next's file tracing cannot infer it: name it
  // explicitly or the standalone server ships without its prompts.
  outputFileTracingIncludes: {
    "/api/chat": ["./lib/forge/skills/**"],
  },
};

export default nextConfig;
