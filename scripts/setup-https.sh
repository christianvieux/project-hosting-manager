#!/usr/bin/env bash

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
CONFIG_DIR="$ROOT_DIR/config"
SITES_DIR="$ROOT_DIR/nginx/sites-available"
ACME_WEBROOT="${ACME_WEBROOT:-/var/lib/letsencrypt}"
RENEWAL_HOOK_DIR="${RENEWAL_HOOK_DIR:-/etc/letsencrypt/renewal-hooks/deploy}"

usage() {
  cat <<'EOF'
Usage:
  bash scripts/setup-https.sh --email <address> <site.conf> [<site.conf> ...]
  bash scripts/setup-https.sh --email <address> --all
  bash scripts/setup-https.sh --check <site.conf> [<site.conf> ...]
  bash scripts/setup-https.sh --check --all

Installs the HTTP challenge route, obtains or reuses one Let's Encrypt
certificate per hostname, enables HTTPS with an HTTP-to-HTTPS redirect, and
configures automatic renewal. DNS must already point each hostname to this
server, and inbound TCP ports 80 and 443 must be open.
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

run_privileged() {
  if ((EUID == 0)); then
    "$@"
  else
    sudo "$@"
  fi
}

prepare_privileged_access() {
  ((EUID == 0)) && return 0
  command -v sudo >/dev/null 2>&1 || die "sudo is required to manage certificates and Nginx"
  if ! sudo -n true 2>/dev/null; then
    sudo -v
  fi
}

MODE="install"
USE_ALL=false
EMAIL=""
declare -a SITE_INPUTS=()

while (($#)); do
  case "$1" in
    --check) MODE="check" ;;
    --all) USE_ALL=true ;;
    --email)
      (($# >= 2)) || die "--email requires an address"
      EMAIL="$2"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    --*) die "Unknown option: $1" ;;
    *) SITE_INPUTS+=("$1") ;;
  esac
  shift
done

if [[ "$USE_ALL" == true ]]; then
  ((${#SITE_INPUTS[@]} == 0)) || die "Do not combine --all with explicit site files"
  shopt -s nullglob
  for site_file in "$SITES_DIR"/*.conf; do
    SITE_INPUTS+=("$(basename "$site_file")")
  done
  shopt -u nullglob
fi

((${#SITE_INPUTS[@]} > 0)) || { usage >&2; exit 1; }

declare -a SITE_NAMES=()
declare -a HOSTNAMES=()
declare -A SEEN_HOSTNAMES=()
for site_input in "${SITE_INPUTS[@]}"; do
  site_name="$(basename "$site_input")"
  [[ "$site_name" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*\.conf$ ]] ||
    die "Invalid site filename: $site_input"
  [[ -f "$SITES_DIR/$site_name" ]] || die "Site template not found: $SITES_DIR/$site_name"
  config_file="$CONFIG_DIR/$site_name"
  [[ -f "$config_file" ]] || die "App config not found: $config_file"

  unset APP_NAME APP_HOSTNAME
  # Deployment configs are trusted shell assignments kept in this repository.
  # shellcheck disable=SC1090
  source "$config_file"
  [[ "${APP_NAME:-}.conf" == "$site_name" ]] || die "$site_name does not match APP_NAME"
  [[ "${APP_HOSTNAME:-}" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$ ]] ||
    die "Invalid certificate hostname '${APP_HOSTNAME:-}' in $config_file"
  [[ "$APP_HOSTNAME" == *.* ]] || die "Certificate hostname must be a fully qualified domain name"
  [[ -z "${SEEN_HOSTNAMES[$APP_HOSTNAME]:-}" ]] ||
    die "Duplicate hostname $APP_HOSTNAME"

  SEEN_HOSTNAMES[$APP_HOSTNAME]="$site_name"
  SITE_NAMES+=("$site_name")
  HOSTNAMES+=("$APP_HOSTNAME")
done

if [[ "$MODE" == "check" ]]; then
  for index in "${!SITE_NAMES[@]}"; do
    echo "OK: ${SITE_NAMES[$index]} (${HOSTNAMES[$index]})"
  done
  exit 0
fi

[[ -n "$EMAIL" ]] || die "--email is required so Let's Encrypt can send expiry and account notices"
[[ "$EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] ||
  die "Invalid email address: $EMAIL"
command -v certbot >/dev/null 2>&1 || die "certbot is required; run scripts/install-deps.sh first"
command -v curl >/dev/null 2>&1 || die "curl is required; run scripts/install-deps.sh first"
command -v nginx >/dev/null 2>&1 || die "nginx is required; run scripts/install-deps.sh first"
command -v systemctl >/dev/null 2>&1 || die "systemctl is required for automatic renewal"
[[ -d /run/systemd/system ]] || die "systemd must be running to configure automatic renewal"
NGINX_BIN="$(command -v nginx)"
SYSTEMCTL_BIN="$(command -v systemctl)"

prepare_privileged_access

echo "Installing HTTP challenge routes..."
bash "$SCRIPT_DIR/install-nginx-site.sh" "${SITE_NAMES[@]}"

probe_name="portfolio-setup-$$-$RANDOM"
probe_file="$(mktemp "${TMPDIR:-/tmp}/portfolio-acme-probe.XXXXXX")"
printf '%s\n' "$probe_name" > "$probe_file"
run_privileged install -d -m 0755 "$ACME_WEBROOT/.well-known/acme-challenge"
run_privileged install -m 0644 \
  "$probe_file" \
  "$ACME_WEBROOT/.well-known/acme-challenge/$probe_name"
rm -f -- "$probe_file"

cleanup_probe() {
  run_privileged rm -f -- "$ACME_WEBROOT/.well-known/acme-challenge/$probe_name" || true
}
trap cleanup_probe EXIT

for hostname in "${HOSTNAMES[@]}"; do
  probe_response="$(curl --fail --silent --show-error \
    --header "Host: $hostname" \
    "http://127.0.0.1/.well-known/acme-challenge/$probe_name")" ||
    die "Nginx did not serve the ACME challenge route for $hostname"
  [[ "$probe_response" == "$probe_name" ]] ||
    die "Unexpected ACME challenge response for $hostname"
done

hook_file="$(mktemp "${TMPDIR:-/tmp}/portfolio-certbot-hook.XXXXXX")"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'set -Eeuo pipefail' \
  "'$NGINX_BIN' -t" \
  "'$SYSTEMCTL_BIN' reload nginx.service" > "$hook_file"
run_privileged install -d -m 0755 "$RENEWAL_HOOK_DIR"
run_privileged install -m 0755 "$hook_file" "$RENEWAL_HOOK_DIR/reload-portfolio-nginx"
rm -f -- "$hook_file"

issuance_failed=false
for index in "${!SITE_NAMES[@]}"; do
  hostname="${HOSTNAMES[$index]}"
  echo
  echo "Obtaining or reusing certificate for $hostname..."
  if ! run_privileged certbot certonly \
      --webroot \
      --webroot-path "$ACME_WEBROOT" \
      --domain "$hostname" \
      --cert-name "$hostname" \
      --email "$EMAIL" \
      --agree-tos \
      --non-interactive \
      --keep-until-expiring; then
    echo "Certificate setup failed for $hostname; continuing with the remaining sites." >&2
    issuance_failed=true
  fi
done

echo
echo "Rendering every successfully certified site with HTTPS..."
bash "$SCRIPT_DIR/install-nginx-site.sh" "${SITE_NAMES[@]}"

if run_privileged systemctl list-unit-files certbot.timer --no-legend 2>/dev/null | grep -q '^certbot.timer'; then
  run_privileged systemctl enable --now certbot.timer
  run_privileged systemctl is-active --quiet certbot.timer ||
    die "certbot.timer was enabled but is not active"
else
  die "certbot.timer is unavailable; automatic renewal is not configured"
fi

cleanup_probe
trap - EXIT

if [[ "$issuance_failed" == true ]]; then
  die "One or more certificates failed; verify public DNS and inbound port 80, then rerun this command"
fi

echo
echo "HTTPS is enabled. Certbot renewal is active and Nginx will reload after renewed certificates are installed."
echo "Test the renewal path at any time with: sudo certbot renew --dry-run"
