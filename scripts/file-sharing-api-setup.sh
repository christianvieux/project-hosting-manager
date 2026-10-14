#!/usr/bin/env bash

set -Eeuo pipefail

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

run_apt_get() {
  run_privileged env DEBIAN_FRONTEND=noninteractive \
    apt-get -o "DPkg::Lock::Timeout=$APT_LOCK_TIMEOUT" "$@"
}

[[ "$APT_LOCK_TIMEOUT" =~ ^[0-9]+$ ]] ||
  die "APT_LOCK_TIMEOUT must be a number of seconds"

echo "Setting up .NET environment..."

if ! command -v dotnet >/dev/null 2>&1 || ! dotnet --list-sdks | grep -q '^9\.'; then
  echo ".NET 9 SDK not found. Installing it for this net9.0 project..."
  [[ -r /etc/os-release ]] || die "Cannot identify this Linux distribution"
  # shellcheck disable=SC1091
  source /etc/os-release

  case "${ID:-}" in
    ubuntu)
      run_apt_get install -y software-properties-common
      run_privileged add-apt-repository --no-update -y ppa:dotnet/backports
      ;;
    debian)
      [[ "${VERSION_ID:-}" == "12" || "${VERSION_ID:-}" == "13" ]] ||
        die ".NET 9 setup supports Debian 12 or 13 (found ${VERSION_ID:-unknown})"
      command -v curl >/dev/null 2>&1 || die "curl is required; run scripts/install-deps.sh first"
      microsoft_repo_package="$(mktemp "${TMPDIR:-/tmp}/packages-microsoft-prod.XXXXXX.deb")"
      trap 'rm -f -- "$microsoft_repo_package"' EXIT
      curl --fail --silent --show-error --location \
        "https://packages.microsoft.com/config/debian/${VERSION_ID}/packages-microsoft-prod.deb" \
        --output "$microsoft_repo_package"
      run_privileged dpkg -i "$microsoft_repo_package"
      rm -f -- "$microsoft_repo_package"
      trap - EXIT
      ;;
    *)
      die ".NET 9 setup supports Ubuntu or Debian (found ${ID:-unknown})"
      ;;
  esac

  run_apt_get update
  run_apt_get install -y dotnet-sdk-9.0
else
  echo ".NET 9 SDK already installed. Skipping..."
fi

echo "Restoring project dependencies..."
dotnet restore file-sharing-api.csproj

echo "Publishing release build..."
dotnet publish file-sharing-api.csproj \
  --configuration Release \
  --no-restore \
  --output publish

echo ".NET setup complete."
