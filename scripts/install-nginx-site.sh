#!/usr/bin/env bash

set -Eeuo pipefail
shopt -u patsub_replacement 2>/dev/null || true

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
SITES_DIR="$ROOT_DIR/nginx/sites-available"
CONFIG_DIR="$ROOT_DIR/config"
SOURCE_SNIPPET="$ROOT_DIR/nginx/snippets/proxy-common.conf"
SOURCE_TLS_SNIPPET="$ROOT_DIR/nginx/snippets/tls-common.conf"

NGINX_CONF_DIR="${NGINX_CONF_DIR:-/etc/nginx/conf.d}"
NGINX_SNIPPET_DIR="${NGINX_SNIPPET_DIR:-/etc/nginx/snippets}"
ACME_WEBROOT="${ACME_WEBROOT:-/var/lib/letsencrypt}"
LETSENCRYPT_LIVE_DIR="${LETSENCRYPT_LIVE_DIR:-/etc/letsencrypt/live}"
TARGET_SNIPPET="$NGINX_SNIPPET_DIR/portfolio-proxy-common.conf"
TARGET_TLS_SNIPPET="$NGINX_SNIPPET_DIR/portfolio-tls-common.conf"

usage() {
  cat <<'EOF'
Usage:
  bash scripts/install-nginx-site.sh <site.conf> [<site.conf> ...]
  bash scripts/install-nginx-site.sh --all
  bash scripts/install-nginx-site.sh --check <site.conf> [<site.conf> ...]
  bash scripts/install-nginx-site.sh --check --all

The installer renders each site from its matching config/<name>.conf, copies the
shared proxy and TLS snippets into /etc/nginx/snippets, validates the complete
Nginx configuration, and reloads Nginx. A site is rendered with HTTPS when its
Let's Encrypt certificate exists, otherwise it remains available over HTTP.
--check performs a local, non-privileged syntax check without changing /etc.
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
  command -v sudo >/dev/null 2>&1 || die "sudo is required to install Nginx configuration"
  if ! sudo -n true 2>/dev/null; then
    sudo -v
  fi
}

render_site() {
  local site_file="$1"
  local proxy_snippet_path="$2"
  local tls_snippet_path="$3"
  local acme_webroot="$4"
  local output_file="$5"
  local listen_port="$6"
  local tls_enabled="$7"
  local certificate_dir="$8"
  local https_listen="$9"
  local site_name config_file content proxy_location http_behavior https_server

  site_name="$(basename "$site_file")"
  config_file="$CONFIG_DIR/$site_name"
  [[ -f "$site_file" ]] || die "Site template not found: $site_file"
  [[ -f "$config_file" ]] || die "Matching app config not found: $config_file"

  unset APP_NAME APP_HOSTNAME APP_PORT
  # Deployment configs are trusted shell assignments kept in this repository.
  # shellcheck disable=SC1090
  source "$config_file"

  [[ -n "${APP_NAME:-}" ]] || die "APP_NAME is required in $config_file"
  [[ -n "${APP_HOSTNAME:-}" ]] || die "APP_HOSTNAME is required in $config_file"
  [[ -n "${APP_PORT:-}" ]] || die "APP_PORT is required in $config_file"
  [[ "$APP_NAME.conf" == "$site_name" ]] ||
    die "$site_name must match APP_NAME '$APP_NAME'"
  [[ "$APP_HOSTNAME" =~ ^[A-Za-z0-9*._-]+$ ]] ||
    die "Invalid APP_HOSTNAME '$APP_HOSTNAME' in $config_file"
  [[ "$APP_PORT" =~ ^[0-9]+$ ]] && ((APP_PORT >= 1 && APP_PORT <= 65535)) ||
    die "APP_PORT must be between 1 and 65535 in $config_file"

  printf -v proxy_location '%s\n' \
    '    location / {' \
    "        include \"$proxy_snippet_path\";" \
    "        proxy_pass http://127.0.0.1:$APP_PORT;" \
    '    }'

  https_server=""
  if [[ "$tls_enabled" == true ]]; then
    printf -v http_behavior '%s\n' \
      '    location / {' \
      '        return 301 https://$host$request_uri;' \
      '    }'
    printf -v https_server '%s\n' \
      'server {' \
      "    listen $https_listen ssl;" \
      "    server_name $APP_HOSTNAME;" \
      '' \
      "    ssl_certificate \"$certificate_dir/fullchain.pem\";" \
      "    ssl_certificate_key \"$certificate_dir/privkey.pem\";" \
      "    include \"$tls_snippet_path\";" \
      '' \
      "$proxy_location" \
      '}'
  else
    http_behavior="$proxy_location"
  fi

  content="$(<"$site_file")"
  content="${content//'{{NGINX_HTTP_LISTEN}}'/$listen_port}"
  content="${content//'{{APP_HOSTNAME}}'/$APP_HOSTNAME}"
  content="${content//'{{ACME_WEBROOT}}'/$acme_webroot}"
  content="${content//'{{HTTP_BEHAVIOR}}'/$http_behavior}"
  content="${content//'{{HTTPS_SERVER}}'/$https_server}"
  [[ "$content" != *'{{'* ]] || die "Unresolved placeholder in $site_file"
  printf '%s\n' "$content" > "$output_file"
}

run_local_nginx_check() {
  local check_root="$1"
  local nginx_config="$check_root/nginx.conf"
  local check_output

  if [[ -z "${NGINX_BIN:-}" ]]; then
    echo "Warning: nginx is not installed; template validation passed, syntax check skipped." >&2
    return 0
  fi

  cat > "$nginx_config" <<EOF
worker_processes 1;
error_log stderr;
pid $check_root/nginx.pid;

events {
    worker_connections 16;
}

http {
    access_log off;
    include $check_root/sites/*.conf;
}
EOF

  if ! check_output="$("$NGINX_BIN" -t -p "$check_root" -c "$nginx_config" 2>&1)"; then
    printf '%s\n' "$check_output" >&2
    if [[ "$check_output" == *"syntax is ok"* &&
          "$check_output" == *"setsockopt(SO_REUSEADDR)"* &&
          "$check_output" == *"Operation not permitted"* ]]; then
      echo "Warning: Nginx syntax passed, but this sandbox forbids the temporary listen socket check." >&2
      return 0
    fi
    return 1
  fi
  printf '%s\n' "$check_output"
}

declare -a TARGETS=()
declare -a BACKUPS=()
declare -a EXISTED=()
TRANSACTION_ACTIVE=false

backup_and_install() {
  local source_file="$1"
  local target_file="$2"
  local index backup_file target_tmp

  index="${#TARGETS[@]}"
  backup_file="$WORK_DIR/backup.$index"
  target_tmp="${target_file}.portfolio-deploy.$$"

  TARGETS+=("$target_file")
  BACKUPS+=("$backup_file")
  EXISTED+=("no")
  if run_privileged test -e "$target_file" || run_privileged test -L "$target_file"; then
    EXISTED[$index]="yes"
    run_privileged cp -a --no-dereference "$target_file" "$backup_file"
  fi

  run_privileged install -m 0644 "$source_file" "$target_tmp"
  run_privileged mv -fT "$target_tmp" "$target_file"
}

rollback() {
  local index target backup

  echo "Restoring the previous Nginx files..." >&2
  set +e
  for ((index=${#TARGETS[@]} - 1; index >= 0; index--)); do
    target="${TARGETS[$index]}"
    backup="${BACKUPS[$index]}"
    if [[ "${EXISTED[$index]}" == "yes" ]]; then
      run_privileged mv -fT "$backup" "$target"
    else
      run_privileged rm -f -- "$target"
    fi
  done
  TRANSACTION_ACTIVE=false

  if [[ -n "${NGINX_BIN:-}" ]]; then
    run_privileged "$NGINX_BIN" -t || true
    if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1 &&
       run_privileged systemctl is-active --quiet nginx.service; then
      run_privileged systemctl reload nginx.service || true
    fi
  fi
  set -e
}

cleanup() {
  local status="$1"
  if [[ "$TRANSACTION_ACTIVE" == true ]]; then
    rollback
  fi
  rm -rf -- "$WORK_DIR"
  return "$status"
}

MODE="install"
USE_ALL=false
declare -a SITE_INPUTS=()

while (($#)); do
  case "$1" in
    --check) MODE="check" ;;
    --all) USE_ALL=true ;;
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
[[ -f "$SOURCE_SNIPPET" ]] || die "Proxy snippet not found: $SOURCE_SNIPPET"
[[ -f "$SOURCE_TLS_SNIPPET" ]] || die "TLS snippet not found: $SOURCE_TLS_SNIPPET"

declare -a SITE_NAMES=()
for site_input in "${SITE_INPUTS[@]}"; do
  site_name="$(basename "$site_input")"
  [[ "$site_name" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*\.conf$ ]] ||
    die "Invalid site filename: $site_input"
  [[ -f "$SITES_DIR/$site_name" ]] || die "Site file not found: $SITES_DIR/$site_name"
  SITE_NAMES+=("$site_name")
done

NGINX_BIN="$(command -v nginx || true)"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/portfolio-nginx.XXXXXX")"
trap 'cleanup $?' EXIT
trap 'exit 130' INT TERM

mkdir -p \
  "$WORK_DIR/check/acme/.well-known/acme-challenge" \
  "$WORK_DIR/check/sites" \
  "$WORK_DIR/check/snippets" \
  "$WORK_DIR/check/tls" \
  "$WORK_DIR/rendered"
cp "$SOURCE_SNIPPET" "$WORK_DIR/check/snippets/portfolio-proxy-common.conf"
cp "$SOURCE_TLS_SNIPPET" "$WORK_DIR/check/snippets/portfolio-tls-common.conf"

CHECK_TLS=false
if command -v openssl >/dev/null 2>&1; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -subj '/CN=localhost' \
    -keyout "$WORK_DIR/check/tls/privkey.pem" \
    -out "$WORK_DIR/check/tls/fullchain.pem" \
    >/dev/null 2>&1
  CHECK_TLS=true
else
  echo "Warning: openssl is unavailable; the TLS render will not be included in nginx -t." >&2
fi

for site_name in "${SITE_NAMES[@]}"; do
  check_tls_enabled="$CHECK_TLS"
  check_certificate_dir="$WORK_DIR/check/tls"
  alternate_tls_enabled=true
  if [[ "$CHECK_TLS" == true ]]; then
    alternate_tls_enabled=false
  fi
  render_site \
    "$SITES_DIR/$site_name" \
    "$WORK_DIR/check/snippets/portfolio-proxy-common.conf" \
    "$WORK_DIR/check/snippets/portfolio-tls-common.conf" \
    "$WORK_DIR/check/acme" \
    "$WORK_DIR/check/sites/$site_name" \
    "unix:$WORK_DIR/check/$site_name.sock" \
    "$check_tls_enabled" \
    "$check_certificate_dir" \
    "unix:$WORK_DIR/check/https-$site_name.sock"
  # Exercise the HTTP-only branch separately when the TLS branch was checked.
  # When openssl is absent, exercise TLS rendering without including it in
  # nginx -t because a valid temporary private key cannot be generated.
  render_site \
    "$SITES_DIR/$site_name" \
    "$WORK_DIR/check/snippets/portfolio-proxy-common.conf" \
    "$WORK_DIR/check/snippets/portfolio-tls-common.conf" \
    "$WORK_DIR/check/acme" \
    "$WORK_DIR/rendered/alternate-$site_name" \
    "80" \
    "$alternate_tls_enabled" \
    "/etc/letsencrypt/live/$APP_HOSTNAME" \
    "443"
done

echo "Checking rendered Nginx configuration..."
run_local_nginx_check "$WORK_DIR/check"

if [[ "$MODE" == "check" ]]; then
  for site_name in "${SITE_NAMES[@]}"; do
    echo "OK: $site_name"
  done
  exit 0
fi

[[ -n "$NGINX_BIN" ]] || die "nginx is required; run scripts/install-deps.sh first"
prepare_privileged_access

for site_name in "${SITE_NAMES[@]}"; do
  config_file="$CONFIG_DIR/$site_name"
  unset APP_HOSTNAME
  # Deployment configs are trusted shell assignments kept in this repository.
  # shellcheck disable=SC1090
  source "$config_file"
  certificate_dir="$LETSENCRYPT_LIVE_DIR/$APP_HOSTNAME"
  tls_enabled=false
  if run_privileged test -r "$certificate_dir/fullchain.pem" &&
     run_privileged test -r "$certificate_dir/privkey.pem"; then
    tls_enabled=true
  elif run_privileged test -e "$certificate_dir/fullchain.pem" ||
       run_privileged test -e "$certificate_dir/privkey.pem"; then
    die "Incomplete certificate files for $APP_HOSTNAME in $certificate_dir"
  fi

  render_site \
    "$SITES_DIR/$site_name" \
    "$TARGET_SNIPPET" \
    "$TARGET_TLS_SNIPPET" \
    "$ACME_WEBROOT" \
    "$WORK_DIR/rendered/$site_name" \
    "80" \
    "$tls_enabled" \
    "$certificate_dir" \
    "443"
done

run_privileged install -d -m 0755 \
  "$ACME_WEBROOT/.well-known/acme-challenge" \
  "$NGINX_CONF_DIR" \
  "$NGINX_SNIPPET_DIR"
TRANSACTION_ACTIVE=true
backup_and_install "$SOURCE_SNIPPET" "$TARGET_SNIPPET"
backup_and_install "$SOURCE_TLS_SNIPPET" "$TARGET_TLS_SNIPPET"
for site_name in "${SITE_NAMES[@]}"; do
  backup_and_install "$WORK_DIR/rendered/$site_name" "$NGINX_CONF_DIR/$site_name"
done

echo "Testing the complete installed Nginx configuration..."
run_privileged "$NGINX_BIN" -t

if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  if run_privileged systemctl is-active --quiet nginx.service; then
    run_privileged systemctl reload nginx.service
  else
    run_privileged systemctl enable --now nginx.service
  fi
else
  run_privileged "$NGINX_BIN" -s reload || run_privileged "$NGINX_BIN"
fi

TRANSACTION_ACTIVE=false
for backup_file in "${BACKUPS[@]}"; do
  rm -f -- "$backup_file"
done

for site_name in "${SITE_NAMES[@]}"; do
  config_file="$CONFIG_DIR/$site_name"
  unset APP_HOSTNAME
  # shellcheck disable=SC1090
  source "$config_file"
  if run_privileged test -r "$LETSENCRYPT_LIVE_DIR/$APP_HOSTNAME/fullchain.pem"; then
    echo "$site_name installed successfully (HTTPS enabled)."
  else
    echo "$site_name installed successfully (HTTP only; no certificate found)."
  fi
done
