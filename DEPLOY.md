# Deploying Forge Web

Forge Web must run on a **long-lived container host**, not timeout-limited
serverless functions. The build and (later) chat flows stream Server-Sent
Events for minutes at a time; the deploy target must keep those connections
open and allow reconnection to an in-progress session (NF-02, NF-04).

## Deploy target

Any container host that supports persistent HTTP connections works:

- **Single VPS** — self-contained `docker compose` stack (Postgres + app + Caddy
  auto-HTTPS). **See [`deploy/README.md`](deploy/README.md)** for the full runbook.
- **Fly.io** — `fly launch` / `fly deploy` against the included `Dockerfile`.
- **Render** — Web Service, Docker runtime.
- **Google Cloud Run** — set request timeout to the max (3600s) and enable
  CPU-always-allocated so streams are not throttled between tokens.
- **AWS ECS / Fargate** — behind an ALB with a generous idle timeout.

Avoid Vercel/Netlify/Lambda-style functions whose request duration is capped —
they will cut long SSE streams.

**HTTPS is required** (not just recommended): secure cookies, HSTS, and the
OAuth/OIDC provider redirects all need `https`. The VPS stack terminates TLS at
Caddy; on a PaaS the platform provides it.

## Container image

The `Dockerfile` is multi-stage and emits the Next.js **standalone** server
(`output: "standalone"` in `next.config.ts`):

```bash
docker build -t forge-web .
docker run --rm -p 3000:3000 \
  -e DATABASE_URL="postgresql://…" \
  -e ANTHROPIC_API_KEY="sk-ant-…" \
  forge-web
```

The server listens on `PORT` (default `3000`) and binds `0.0.0.0`.

## Required environment variables

Server-only (never exposed to the browser — see SP-01). Full template with
setup notes: `.env.example` (local) and `deploy/env.example` (VPS/compose).

| Variable | Purpose |
| --- | --- |
| `ANTHROPIC_API_KEY` | Server-side Anthropic Messages auth |
| `DATABASE_URL` | PostgreSQL connection string (Prisma) |
| `AUTH_SECRET` | Auth.js session-encryption secret (`openssl rand -base64 33`) |
| `AUTH_*` provider vars | Selectable SSO — set at least one of Google / Microsoft Entra ID / GitHub / generic OIDC (see `.env.example`) |
| `AUTH_ALLOWED_EMAIL_DOMAINS` | Sign-in domain allow-list — **fail-closed in production** (unset in prod refuses all sign-ins) |
| `AUTH_URL` | Absolute public origin (`https://<domain>`) so OIDC callbacks resolve behind a proxy |
| `DEFAULT_MONTHLY_TOKEN_LIMIT` | Optional per-user token cap for new users (empty = unlimited) |

## Database migrations

Schema changes are applied with Prisma. In deployment run:

```bash
npm run db:migrate:deploy   # prisma migrate deploy
```

The base schema currently defines only the datasource + generator; domain
tables are added by their owning features as migrations.

## Health check

`GET /api/health` returns `{ "status": "ok", … }` (Node runtime). Point the
platform's health probe at this path.
