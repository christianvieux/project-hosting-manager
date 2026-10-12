#!/usr/bin/env bash

set -Eeuo pipefail

APT_LOCK_TIMEOUT="${APT_LOCK_TIMEOUT:-300}"
CHAPTERLIST_PYTHON_VERSION="${CHAPTERLIST_PYTHON_VERSION:-3.12}"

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

[[ "$APT_LOCK_TIMEOUT" =~ ^[0-9]+$ ]] || {
  echo "APT_LOCK_TIMEOUT must be a number of seconds." >&2
  exit 1
}
[[ "$CHAPTERLIST_PYTHON_VERSION" =~ ^[0-9]+\.[0-9]+$ ]] || {
  echo "CHAPTERLIST_PYTHON_VERSION must be a major.minor version such as 3.12." >&2
  exit 1
}

echo "Setting up Python $CHAPTERLIST_PYTHON_VERSION environment..."

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python3 is not installed. Please install it."
  exit 1
fi

if ! dpkg -s python3-venv >/dev/null 2>&1; then
  echo "python3-venv not found. Installing..."
  run_apt_get update
  run_apt_get install -y python3-venv
fi

if [[ -x "env/bin/python" ]]; then
  env_python_version="$(env/bin/python -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
  if [[ "$env_python_version" != "$CHAPTERLIST_PYTHON_VERSION" ]]; then
    backup_name="env.python-$env_python_version.$(date +%Y%m%d%H%M%S)"
    echo "Existing environment uses Python $env_python_version; moving it to $backup_name"
    mv env "$backup_name"
  fi
fi

if [[ ! -x "env/bin/python" ]]; then
  if [[ -e env ]]; then
    backup_name="env.invalid.$(date +%Y%m%d%H%M%S)"
    echo "Existing env directory is not a valid virtual environment; moving it to $backup_name"
    mv env "$backup_name"
  fi
  command -v uv >/dev/null 2>&1 || {
    echo "uv is required to install Python $CHAPTERLIST_PYTHON_VERSION; run scripts/install-deps.sh first." >&2
    exit 1
  }
  echo "Creating virtual environment with Python $CHAPTERLIST_PYTHON_VERSION..."
  uv venv --python "$CHAPTERLIST_PYTHON_VERSION" --seed env
else
  echo "Compatible virtual environment found. Skipping creation..."
fi

echo "Upgrading pip..."
env/bin/python -m pip install --upgrade pip

echo "Installing dependencies..."
env/bin/python -m pip install -r requirements.txt

echo "Python setup complete."
