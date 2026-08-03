#!/usr/bin/env bash
#
# Forge Web — VPS prerequisites installer.
#
# Prepares a fresh Ubuntu/Debian host for the `docker compose` deploy stack:
#   • Docker Engine + the Compose plugin (Docker's official apt repository)
#   • Git (to clone this repo)
#   • Adds your login user to the `docker` group (run docker without sudo)
#   • (optional) Opens the firewall for HTTP/HTTPS via ufw
#
# It does NOT deploy the app or write any secrets — after this runs, follow
# deploy/README.md (clone, cp env.example .env, docker compose up -d --build).
#
# Idempotent: safe to re-run. Usage:
#   sudo ./provision-vps.sh                 # install + configure ufw (80/443/SSH)
#   sudo ./provision-vps.sh --no-firewall   # skip all ufw changes
#   sudo ./provision-vps.sh --user alice     # add a specific user to `docker`
#
set -euo pipefail

CONFIGURE_FIREWALL=1
TARGET_USER="${SUDO_USER:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --no-firewall) CONFIGURE_FIREWALL=0 ;;
    --user) TARGET_USER="${2:?--user needs a username}"; shift ;;
    -h|--help)
      # Print only the leading comment header (stop at the first code line).
      awk 'NR==1 {next} /^#/ {sub(/^# ?/, ""); print; next} {exit}' "$0"
      exit 0 ;;
    *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

log() { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWARN:\033[0m %s\n' "$*" >&2; }

# --- Preflight ---------------------------------------------------------------
if [ "$(id -u)" -ne 0 ]; then
  echo "This script must run as root. Re-run with: sudo $0 $*" >&2
  exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
  echo "This script targets Debian/Ubuntu (apt-get not found)." >&2
  echo "For other distros, install Docker Engine + Compose plugin per" >&2
  echo "https://docs.docker.com/engine/install/ then re-run with --no-firewall." >&2
  exit 1
fi

# shellcheck disable=SC1091
. /etc/os-release
DISTRO_ID="${ID:-}"          # ubuntu | debian
DISTRO_CODENAME="${VERSION_CODENAME:-}"
case "$DISTRO_ID" in
  ubuntu|debian) ;;
  *) warn "Untested distro '$DISTRO_ID' — proceeding using the '$DISTRO_ID' Docker repo." ;;
esac

export DEBIAN_FRONTEND=noninteractive

# --- Base packages -----------------------------------------------------------
log "Updating apt and installing base packages (git, curl, ca-certificates, gnupg)"
apt-get update -y
apt-get install -y ca-certificates curl gnupg git

# --- Docker apt repository ----------------------------------------------------
# Official install method: https://docs.docker.com/engine/install/ubuntu/
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  log "Docker Engine + Compose plugin already present — skipping repo setup"
else
  log "Adding Docker's official apt repository"
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/${DISTRO_ID}/gpg" \
    -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc

  ARCH="$(dpkg --print-architecture)"
  echo "deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.asc] \
https://download.docker.com/linux/${DISTRO_ID} ${DISTRO_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list

  log "Installing Docker Engine, CLI, containerd, buildx, and the Compose plugin"
  apt-get update -y
  apt-get install -y \
    docker-ce docker-ce-cli containerd.io \
    docker-buildx-plugin docker-compose-plugin
fi

log "Enabling and starting the Docker service"
systemctl enable --now docker

# --- Non-root docker access --------------------------------------------------
if [ -n "$TARGET_USER" ] && id "$TARGET_USER" >/dev/null 2>&1; then
  if id -nG "$TARGET_USER" | tr ' ' '\n' | grep -qx docker; then
    log "User '$TARGET_USER' is already in the 'docker' group"
  else
    log "Adding user '$TARGET_USER' to the 'docker' group"
    usermod -aG docker "$TARGET_USER"
    warn "Log out and back in (or run 'newgrp docker') for '$TARGET_USER' to use docker without sudo."
  fi
else
  warn "No target user resolved for the 'docker' group. Re-run with: --user <name> (or invoke via sudo)."
fi

# --- Firewall (optional) -----------------------------------------------------
# Only Caddy needs to be reachable (80/443). SSH is allowed FIRST so enabling
# ufw over an SSH session can't lock you out.
if [ "$CONFIGURE_FIREWALL" -eq 1 ]; then
  log "Configuring ufw firewall (allow SSH, 80/tcp, 443/tcp)"
  apt-get install -y ufw
  ufw allow OpenSSH || ufw allow 22/tcp
  ufw allow 80/tcp
  ufw allow 443/tcp
  if ufw status | grep -q "Status: active"; then
    ufw reload
  else
    ufw --force enable
  fi
  ufw status verbose
else
  log "Skipping firewall configuration (--no-firewall)"
  warn "Ensure ports 80 and 443 are open in your VPS provider's security group / firewall."
fi

# --- Summary -----------------------------------------------------------------
log "Verifying installed versions"
docker --version
docker compose version
git --version

cat <<'NEXT'

Prerequisites installed. Next steps (see deploy/README.md):

  git clone <your-repo-url> forge-web && cd forge-web/deploy
  cp env.example .env
  nano .env            # DOMAIN, POSTGRES_PASSWORD, ANTHROPIC_API_KEY,
                       # AUTH_SECRET, AUTH_MICROSOFT_ENTRA_ID_*,
                       # AUTH_ALLOWED_EMAIL_DOMAINS
  docker compose up -d --build

Point DNS (A / AAAA) for your DOMAIN at this VPS BEFORE starting, so Caddy can
issue a certificate on first run.
NEXT
