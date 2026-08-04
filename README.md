# Forge Web

Turn a product idea into a **21-section PRD** — and, optionally, decompose it into
a product vision plus per-feature docs — through a team chat interface, powered by
Claude. A self-hostable, multi-user **Next.js + TypeScript** web app with pluggable
SSO, per-user usage metering, and human approval on every generated artifact.

Chat an idea → generate a PRD → review/edit/approve → (optionally) decompose →
export. That's the whole product. It authors documents; it does not build software.

---

## Features

- **PRD authoring** — chat an idea, answer clarifying questions, generate a
  structured 21-section PRD. Edit any section, regenerate individual sections, and
  approve a final version.
- **Decomposition (optional)** — split an approved PRD into a product vision and
  self-contained feature documents.
- **Human approval checkpoints** — every generated artifact is reviewed and
  approved before it becomes a terminal deliverable; editing an approved artifact
  re-locks it.
- **Pluggable SSO** — Google, Microsoft Entra ID, GitHub, and any generic OIDC
  provider (Okta / Auth0 / Keycloak / Authentik). Enable one or more; the sign-in
  screen adapts automatically.
- **Access control** — an email-domain allow-list (fail-closed in production) on
  top of your IdP, so you decide who can sign in.
- **Usage metering & limits** — per-user token accounting with an optional default
  monthly cap, so a shared API key stays bounded.
- **Streaming** — responses stream token-by-token over SSE and survive reconnects.
- **Export** — download generated artifacts.
- **Pluggable model backend** — `LLM_PROVIDER` switches between the Anthropic
  Messages API and any OpenAI-compatible `/chat/completions` endpoint (local
  Ollama / LM Studio / vLLM, or a cloud provider). Non-Anthropic backends don't
  support prompt caching, thinking, or effort — those settings are ignored.

## Tech stack

Next.js 16 (App Router) · React 19 · TypeScript (strict) · pluggable LLM backend
(Anthropic Messages API via `@anthropic-ai/sdk`, or any OpenAI-compatible
endpoint via `openai`, selected by `LLM_PROVIDER`) · Prisma 7 + PostgreSQL ·
Auth.js v5 (NextAuth) with JWT sessions · Docker + Caddy (automatic HTTPS) for
single-VPS deploys.

---

## Quickstart (local)

Prerequisites: Node.js 22+, a PostgreSQL database, and an
[Anthropic API key](https://console.anthropic.com/).

```bash
git clone https://github.com/lithiumriver/open-forge-web.git
cd open-forge-web
npm install                   # runs `prisma generate` (postinstall)
cp .env.example .env          # fill in the values below
npm run db:migrate:deploy     # apply the schema to your database
npm run dev                   # http://localhost:3000
```

Minimum `.env` to boot: `ANTHROPIC_API_KEY`, `DATABASE_URL`, `AUTH_SECRET`
(`openssl rand -base64 33`), and **at least one SSO provider** (below). In
development the sign-in allow-list defaults to open, so you can sign in with any
account of a configured provider. Health check: `GET /api/health`.

## Authentication — pick your provider(s)

A provider appears on the sign-in screen only when its environment variables are
set, so you choose any combination at deploy time. For each provider you enable,
register this callback URL with the identity provider:

```
<origin>/api/auth/callback/<provider-id>
```

| Provider | `<provider-id>` | Required env vars |
| --- | --- | --- |
| Google | `google` | `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` |
| Microsoft Entra ID | `microsoft-entra-id` | `AUTH_MICROSOFT_ENTRA_ID_ID`, `AUTH_MICROSOFT_ENTRA_ID_SECRET` (+ optional `AUTH_MICROSOFT_ENTRA_ID_ISSUER`) |
| GitHub | `github` | `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` |
| Generic OIDC | `oidc` | `AUTH_OIDC_ID`, `AUTH_OIDC_SECRET`, `AUTH_OIDC_ISSUER` (+ optional `AUTH_OIDC_NAME`) |

Notes:

- **Microsoft** `AUTH_MICROSOFT_ENTRA_ID_ISSUER` is optional. Set it
  (`https://login.microsoftonline.com/<tenant-id>/v2.0`, **no trailing slash**) to
  lock sign-in to a single tenant; leave it unset for the multi-tenant default.
- **Restrict who can sign in** with `AUTH_ALLOWED_EMAIL_DOMAINS` (comma-separated).
  It is **fail-closed in production**: unset in production refuses all sign-ins.
  Strongly recommended for Google / GitHub / multi-tenant Microsoft, which
  otherwise admit any account.

See [`.env.example`](.env.example) for every variable with setup notes.

## Commands

```bash
npm run dev            # local dev server
npm run lint           # ESLint
npm run format:check   # Prettier --check
npm run typecheck      # tsc --noEmit
npm run build          # next build
npm test               # Vitest (skips live-DB/integration suites by default)
```

CI runs `lint` + `format:check` + `typecheck` + `build`, plus the test suite with
a live Postgres service. To run the DB-gated suites locally with an ephemeral
Postgres (needs Docker): `RUN_DB_TESTS=docker npm test`.

## Deployment

Any container host that keeps long-lived HTTP connections open works (the app
streams SSE for minutes at a time — avoid request-capped serverless functions).

- **Single VPS** — a self-contained `docker compose` stack (Postgres + app + Caddy
  automatic HTTPS). See [`deploy/README.md`](deploy/README.md) for the full runbook,
  and [`deploy/provision-vps.sh`](deploy/provision-vps.sh) to install Docker on a
  fresh host.
- **PaaS** (Fly.io / Render / Cloud Run / ECS) — build the included `Dockerfile`.
  See [`DEPLOY.md`](DEPLOY.md).

HTTPS is required (secure cookies, HSTS, and OAuth redirects all need it).

## Configuration reference

| Variable | Required | Purpose |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | yes | Server-side Anthropic Messages calls |
| `DATABASE_URL` | yes | PostgreSQL connection string (Prisma) |
| `AUTH_SECRET` | yes | Auth.js session-encryption secret |
| `AUTH_*` provider vars | one set | Enable one or more SSO providers (table above) |
| `AUTH_ALLOWED_EMAIL_DOMAINS` | prod-recommended | Sign-in allow-list (fail-closed in prod) |
| `DEFAULT_MONTHLY_TOKEN_LIMIT` | no | Default per-user monthly token cap for new users |
| `AUTH_URL` | proxied deploys | Absolute public origin so OAuth callbacks resolve |

Server-only variables are read and validated in `lib/env.ts`, which is guarded by
`server-only` so they can never reach the browser.

## Project layout

```
app/          Next.js App Router (routes, layout, API handlers)
components/    React components (PRD chat, pipeline, projects, admin)
lib/          Server-only libraries: anthropic (Messages client), auth,
              prd, pipeline, projects, usage/limits, env, db
prisma/       Schema + migrations
tests/        Vitest suites
deploy/       Single-VPS docker compose stack + provisioning
```

## Acknowledgements

Forge Web began as the PRD-authoring flow of **Agent Forge**, an open-source
Claude Code agent toolkit, reworked into a hosted, self-servable web app.

## License

[MIT](LICENSE).
