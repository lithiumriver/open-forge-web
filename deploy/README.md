# Deploying Forge Web to a single VPS

A self-contained stack via `docker compose`: **Postgres → migrate → app → Caddy
(automatic HTTPS)**. Only Caddy is exposed to the internet (ports 80/443); the
app and database stay on the internal Docker network.

## Prerequisites

- A VPS (2 vCPU / 2 GB RAM is plenty for the v1 target of < 10 users) running a
  recent Linux (Ubuntu 24.04 assumed below).
- **Docker Engine + the Compose plugin** — installed for you by
  `provision-vps.sh` (Step 2), along with Git and the host firewall.
- A **domain** with a DNS `A` (and optionally `AAAA`) record pointing at the
  VPS's public IP. HTTPS and OAuth both require it — a bare IP over `http` will
  not work.
- Ports **80 and 443** open in the VPS provider's security group. (The
  provisioning script opens the host's own `ufw` firewall; a cloud provider's
  external firewall is separate and must be opened in their console.)
- **At least one SSO provider** registered (Google / Microsoft Entra ID / GitHub
  / generic OIDC — see the main [README](../README.md#authentication--pick-your-providers)).
  For each, register the callback URL
  `https://<DOMAIN>/api/auth/callback/<provider-id>` and copy the client id +
  secret into `.env` (Step 3). For Microsoft, also add the `email` optional
  ID-token claim.

## 1. Get the code onto the VPS

```bash
sudo apt-get update && sudo apt-get install -y git   # if Git isn't already present
git clone <your-repo-url> forge-web && cd forge-web
```

> Private repo? The VPS needs read access to clone — add a **deploy key**
> (read-only SSH key in the repo's Settings → Deploy keys) or use a
> fine-grained PAT with read-only Contents scope.

## 2. Install prerequisites (Docker, firewall)

```bash
sudo ./deploy/provision-vps.sh          # add --no-firewall to skip ufw changes
```

Installs Docker Engine + the Compose plugin, ensures Git, adds your login user
to the `docker` group, and opens `ufw` for SSH + 80/443. It writes no secrets
and is safe to re-run. **Log out and back in** afterwards so your shell picks up
the `docker` group (or run `newgrp docker`).

## 3. Configure secrets

```bash
cd deploy
cp env.example .env
nano .env          # fill in DOMAIN, POSTGRES_PASSWORD, ANTHROPIC_API_KEY,
                   # AUTH_SECRET (openssl rand -base64 33), the vars for at least
                   # one SSO provider (see env.example), and
                   # AUTH_ALLOWED_EMAIL_DOMAINS (recommended — fail-closed in prod).
```

> `deploy/.env` is gitignored — keep the real secrets only on the VPS.

## 4. Build + start

```bash
docker compose up -d --build
```

Order is enforced by the compose file: `db` becomes healthy → `migrate` runs
`prisma migrate deploy` and exits 0 → `app` starts and passes its `/api/health`
check → `caddy` starts and fetches a Let's Encrypt certificate for your domain.

Watch it come up:

```bash
docker compose ps
docker compose logs -f caddy   # first run: watch the cert get issued
docker compose logs -f app
```

Then browse to `https://<DOMAIN>` and sign in with one of your configured providers.

## 5. Updates / redeploys

```bash
git pull
docker compose up -d --build   # rebuilds app; `migrate` re-runs (idempotent)
```

## Operations

**Migrations** run automatically on every `up` via the one-shot `migrate`
service (idempotent — already-applied migrations are skipped). To run manually:

```bash
docker compose run --rm migrate
```

**Database backup** (self-hosted Postgres — you own this):

```bash
docker compose exec db pg_dump -U forge forge_web > backup-$(date +%F).sql
# restore:  docker compose exec -T db psql -U forge forge_web < backup.sql
```

Schedule it with cron and copy the dump off-box.

**Logs / restart / stop:**

```bash
docker compose logs -f app
docker compose restart app
docker compose down            # stop (volumes/data preserved)
docker compose down -v         # stop AND DELETE the database volume — careful
```

## Troubleshooting

- **Caddy can't get a cert** — DNS not pointing at the VPS yet, or 80/443
  blocked. Check `docker compose logs caddy`; fix DNS/firewall, then
  `docker compose restart caddy`.
- **Nobody can sign in (all sign-ins refused)** — `AUTH_ALLOWED_EMAIL_DOMAINS`
  is unset/empty; production is fail-closed by design. Set it and
  `docker compose up -d`.
- **No sign-in buttons on `/signin`** — no provider is configured. Set at least
  one provider's env vars in `.env` and `docker compose up -d`.
- **Sign-in redirect mismatch** (e.g. Microsoft `AADSTS50011`, Google
  `redirect_uri_mismatch`) — the callback URL registered with the provider must
  be exactly `https://<DOMAIN>/api/auth/callback/<provider-id>`.
- **Microsoft: `issuer property does not match`** — `AUTH_MICROSOFT_ENTRA_ID_ISSUER`
  has a trailing slash or the wrong tenant; use `.../v2.0` (no trailing slash), or
  unset it for multi-tenant.
- **Microsoft: user denied** — the token lacks an `email` claim; add the `email`
  optional claim in Entra (the app also falls back to the UPN/`preferred_username`).
- **`app` unhealthy** — `docker compose logs app`; usually a missing/invalid env
  var (`ANTHROPIC_API_KEY`, `DATABASE_URL`, or `AUTH_SECRET`).

## What this stack does NOT include (consider for real production)

- Off-box, tested database backups + a restore drill.
- Log shipping / metrics / alerting.
- A staging environment and a rollback plan.
- Managed Postgres (higher durability than a single-VPS volume) — switch
  `DATABASE_URL` to an external DB and drop the `db`/`migrate`-dependency wiring
  if you outgrow self-hosting.
