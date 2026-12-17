#!/usr/bin/env bash
#
# Installs the Qlar WhatsApp connector on a Linux server (a VPS) and starts it.
#
# The Qlar CMS prints the line that runs this script, with your own address and one-time code:
#
#   curl -fsSL https://github.com/qlar-ai/qlar-baileys-connector/releases/download/v<version>/install.sh -o qlar-install.sh && bash qlar-install.sh --hub <address> --code <code>
#
# What it does:
#   1. installs Docker when the server has none (Docker's own script, get.docker.com);
#   2. replaces an earlier qlar-connector container, keeping its volume, so the linked number stays;
#   3. starts ghcr.io/qlar-ai/qlar-connector:<version> with `enroll`, restarting with the server.
#
# Running it again is safe: it upgrades the container to this script's version and reconnects the
# number that is already linked (the pairing code is then ignored).
#
# The released script has its version filled in; this copy in the repository holds a placeholder.

set -euo pipefail

VERSION="__CONNECTOR_VERSION__"
IMAGE="ghcr.io/qlar-ai/qlar-connector:${VERSION}"
CONTAINER="qlar-connector"
VOLUME="qlar-connector-state"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nqlar-install: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Installs the Qlar WhatsApp connector ${VERSION} with Docker and starts it.

Usage: bash qlar-install.sh --hub <address> [--code <pairing code>]

  --hub    The Qlar address shown in the CMS.
  --code   The one-time pairing code from the CMS. Not needed when this server
           already has a linked number: the connector then reconnects it.
EOF
}

HUB=""
CODE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --hub) HUB="${2:-}"; shift 2 ;;
    --code) CODE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

case "$VERSION" in
  __*) die "this is the repository copy of the script; download install.sh from a release instead" ;;
esac

[ -n "$HUB" ] || { usage >&2; die "--hub is required: copy the line from the Qlar CMS"; }
case "$HUB" in
  https://*|http://localhost*) ;;
  *) die "--hub must be the https:// address shown in the Qlar CMS, got: $HUB" ;;
esac

[ "$(uname -s)" = "Linux" ] || die "this script runs on a Linux server; on another system use the Docker or Node lines from the CMS"

case "$(uname -m)" in
  x86_64|amd64|aarch64|arm64) ;;
  *) die "unsupported processor $(uname -m): the connector image is built for x86_64 and arm64" ;;
esac

# Docker needs root. Re-run under sudo, which asks for the password on the terminal when it needs one
# (that is why the CMS's ssh line uses -t).
if [ "$(id -u)" -ne 0 ]; then
  [ -f "$0" ] || die "run the downloaded file (bash qlar-install.sh ...), not a pipe into bash"
  command -v sudo >/dev/null 2>&1 || die "run this as root: this user is not root and sudo is not installed"
  say "Docker needs root: continuing with sudo"
  rerun_args=(--hub "$HUB")
  if [ -n "$CODE" ]; then
    rerun_args+=(--code "$CODE")
  fi
  exec sudo bash "$0" "${rerun_args[@]}"
fi

if ! command -v docker >/dev/null 2>&1; then
  say "Docker is not installed: installing it with Docker's own script (get.docker.com)"
  command -v curl >/dev/null 2>&1 || die "curl is needed to install Docker"
  curl -fsSL https://get.docker.com | sh
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl enable --now docker >/dev/null 2>&1 || true
fi
docker info >/dev/null 2>&1 || die "Docker is installed but not running: start it (systemctl start docker) and run this again"

linked_before=false
if docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  linked_before=true
fi

if [ -z "$CODE" ] && [ "$linked_before" = false ]; then
  die "--code is required: nothing is linked on this server yet. Create a code in the Qlar CMS"
fi

say "Downloading the connector ${VERSION}"
docker pull "$IMAGE"

if docker container inspect "$CONTAINER" >/dev/null 2>&1; then
  say "Replacing the existing ${CONTAINER} container (the volume ${VOLUME} and its linked number are kept)"
  # Stop it first: a stopped connector releases the lock on its state folder. Killed by rm -f, it leaves the
  # lock behind, and the new one waits 20 s for it and prints an error meanwhile.
  docker stop -t 15 "$CONTAINER" >/dev/null 2>&1 || true
  docker rm -f "$CONTAINER" >/dev/null
fi

say "Starting the connector"
run_args=(
  -d --name "$CONTAINER" --restart unless-stopped
  -e "QLAR_HUB_URL=${HUB}"
  -v "${VOLUME}:/state"
)
if [ -n "$CODE" ]; then
  run_args+=(-e "QLAR_PAIRING_CODE=${CODE}")
fi
docker run "${run_args[@]}" "$IMAGE" enroll >/dev/null

# Give it a moment to reach Qlar, then show what it said.
sleep 10
running="$(docker container inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)"
say "Connector output so far"
docker logs --tail 20 "$CONTAINER" 2>&1 || true

if [ "$running" != "true" ]; then
  die "the connector stopped. Read its output above; a used or expired code needs a new one from the Qlar CMS"
fi

if [ "$linked_before" = true ]; then
  next="If a number was already linked on this server, the connector reconnects it and needs no QR code.
Otherwise go back to the Qlar CMS: a QR code appears there. Scan it on the phone (WhatsApp > Linked devices > Link a device)."
else
  next="Go back to the Qlar CMS: a QR code appears there. Scan it on the phone (WhatsApp > Linked devices > Link a device)."
fi

# Logged in as root, the commands below need no sudo (a minimal server may not even have it).
sudo_prefix=""
if [ -n "${SUDO_USER:-}" ]; then
  sudo_prefix="sudo "
fi

cat <<EOF

==> The connector ${VERSION} is running and starts again when the server restarts.

${next}

Useful commands on this server:
  ${sudo_prefix}docker logs -f ${CONTAINER}     follow its output (Ctrl+C stops following, not the connector)
  ${sudo_prefix}docker restart ${CONTAINER}     restart it; the linked number stays
  ${sudo_prefix}docker stop ${CONTAINER}        stop it; the number stays in the volume ${VOLUME}
  ${sudo_prefix}docker rm ${CONTAINER}          then remove it (stop first, so it releases its state folder)
EOF
