#!/usr/bin/env bash

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EMAIL=""
SKIP_HTTPS=false

usage() {
  cat <<'EOF'
Usage:
  bash scripts/bootstrap-server.sh --email <address>
  bash scripts/bootstrap-server.sh --skip-https

Bootstraps a fresh Debian/Ubuntu systemd server after this repository has been
cloned: installs host dependencies, runs deployment preflight, deploys every
app and Nginx site, then obtains certificates and enables automatic HTTPS.

Use --skip-https only when DNS is not ready. Later run:
  bash scripts/setup-https.sh --email <address> --all
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

while (($#)); do
  case "$1" in
    --email)
      (($# >= 2)) || die "--email requires an address"
      EMAIL="$2"
      shift
      ;;
    --skip-https) SKIP_HTTPS=true ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown argument: $1" ;;
  esac
  shift
done

if [[ "$SKIP_HTTPS" == false && -z "$EMAIL" ]]; then
  die "--email is required unless --skip-https is used"
fi

if ((EUID == 0)) && [[ -n "${SUDO_USER:-}" ]]; then
  die "Run this script as your normal login user, not with sudo; it elevates only the required operations"
fi

echo "Step 1/4: Installing host dependencies..."
bash "$SCRIPT_DIR/install-deps.sh"

echo
echo "Step 2/4: Running deployment preflight..."
bash "$SCRIPT_DIR/deploy-all.sh" --check
bash "$SCRIPT_DIR/setup-https.sh" --check --all

echo
echo "Step 3/4: Deploying applications and HTTP sites..."
bash "$SCRIPT_DIR/deploy-all.sh"

echo
if [[ "$SKIP_HTTPS" == true ]]; then
  echo "Step 4/4: HTTPS skipped. The applications remain available over HTTP."
  echo "After DNS is ready, run: bash scripts/setup-https.sh --email <address> --all"
else
  echo "Step 4/4: Obtaining certificates and enabling HTTPS..."
  bash "$SCRIPT_DIR/setup-https.sh" --email "$EMAIL" --all
fi

echo
echo "Server bootstrap completed successfully."
