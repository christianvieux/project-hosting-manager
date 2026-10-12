#!/usr/bin/env bash

set -Eeuo pipefail

NODE_MAJOR="${NODE_MAJOR:-24}"
UV_VERSION="${UV_VERSION:-0.13.0}"
APT_LOCK_TIMEOUT="${APT_LOCK_TIMEOUT:-300}"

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
  command -v sudo >/dev/null 2>&1 || die "sudo is required when not running as root"
  if ! sudo -n true 2>/dev/null; then
    sudo -v
  fi
}

run_apt_get() {
  run_privileged env DEBIAN_FRONTEND=noninteractive \
    apt-get -o "DPkg::Lock::Timeout=$APT_LOCK_TIMEOUT" "$@"
}

if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ ]]; then
  die "NODE_MAJOR must be a number (for example, NODE_MAJOR=24)."
fi
[[ "$UV_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "UV_VERSION must be a version number (for example, UV_VERSION=0.13.0)."
[[ "$APT_LOCK_TIMEOUT" =~ ^[0-9]+$ ]] ||
  die "APT_LOCK_TIMEOUT must be a number of seconds"

if ! command -v apt-get >/dev/null 2>&1; then
  die "This bootstrap supports only Debian/Ubuntu hosts with apt-get"
fi

prepare_privileged_access

echo "Updating package list..."
echo "Package operations will wait up to $APT_LOCK_TIMEOUT seconds for Ubuntu's automatic updater."
run_apt_get update

echo "Installing host packages..."
run_apt_get install -y \
  build-essential \
  ca-certificates \
  certbot \
  curl \
  git \
  gnupg \
  nginx \
  python3 \
  python3-pip \
  python3-venv \
  software-properties-common

installed_node_major=0
if command -v node >/dev/null 2>&1; then
  installed_node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
fi

if ((installed_node_major < NODE_MAJOR)); then
  echo "Installing Node.js $NODE_MAJOR..."
  nodesource_setup="$(mktemp "${TMPDIR:-/tmp}/nodesource.XXXXXX.sh")"
  trap 'rm -f -- "$nodesource_setup"' EXIT
  curl --fail --silent --show-error --location \
    "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" \
    --output "$nodesource_setup"
  run_privileged bash "$nodesource_setup"
  run_apt_get install -y nodejs
  rm -f -- "$nodesource_setup"
  trap - EXIT
else
  echo "Compatible Node.js already installed: $(node --version)"
fi

command -v node >/dev/null 2>&1 || die "Node.js installation did not provide node"
command -v npm >/dev/null 2>&1 || die "Node.js installation did not provide npm"

installed_uv_version=""
if command -v uv >/dev/null 2>&1; then
  installed_uv_version="$(uv --version | awk '{print $2}')"
fi

if [[ "$installed_uv_version" != "$UV_VERSION" ]]; then
  echo "Installing uv $UV_VERSION for application-specific Python runtimes..."
  uv_installer="$(mktemp "${TMPDIR:-/tmp}/uv-installer.XXXXXX.sh")"
  trap 'rm -f -- "${nodesource_setup:-}" "${uv_installer:-}"' EXIT
  curl --fail --silent --show-error --location \
    "https://astral.sh/uv/$UV_VERSION/install.sh" \
    --output "$uv_installer"
  run_privileged env UV_UNMANAGED_INSTALL=/usr/local/bin sh "$uv_installer"
  rm -f -- "$uv_installer"
  trap - EXIT
fi

command -v uv >/dev/null 2>&1 || die "uv installation did not provide uv"

if [[ -d /run/systemd/system ]]; then
  run_privileged systemctl enable --now nginx.service
  if run_privileged systemctl list-unit-files certbot.timer --no-legend 2>/dev/null | grep -q '^certbot.timer'; then
    run_privileged systemctl enable --now certbot.timer
  else
    die "The Certbot package did not provide certbot.timer; automatic renewal cannot be guaranteed"
  fi
fi

echo "Installed versions:"
node -v
npm -v
git --version
nginx -v
certbot --version
uv --version

echo "Python: $(python3 --version)"
