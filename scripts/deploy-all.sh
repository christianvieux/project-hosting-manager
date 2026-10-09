#!/usr/bin/env bash

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if (($# > 1)) || { (($# == 1)) && [[ "$1" != "--check" ]]; }; then
  echo "Usage: bash scripts/deploy-all.sh [--check]" >&2
  exit 1
fi

if [[ "${1:-}" == "--check" ]]; then
  bash "$SCRIPT_DIR/deploy-app.sh" --check --all
  bash "$SCRIPT_DIR/install-nginx-site.sh" --check --all
  echo "All deployment configs passed preflight checks."
  exit 0
fi

bash "$SCRIPT_DIR/deploy-app.sh" --all
bash "$SCRIPT_DIR/install-nginx-site.sh" --all

echo "All apps and Nginx sites deployed successfully."
