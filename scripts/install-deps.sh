#!/usr/bin/env bash

set -Eeuo pipefail

NODE_MAJOR="${NODE_MAJOR:-22}"

if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ ]]; then
  echo "NODE_MAJOR must be a number (for example, NODE_MAJOR=22)." >&2
  exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
  echo "This bootstrap script currently supports Debian/Ubuntu hosts with apt." >&2
  echo "Install curl, git, nginx, Node.js, npm, Python 3, and python3-venv manually on this host." >&2
  exit 1
fi

echo "Updating package list..."
sudo apt-get update

echo "Installing basic packages..."
sudo apt-get install -y ca-certificates curl git nginx python3 python3-pip python3-venv software-properties-common

installed_node_major=0
if command -v node >/dev/null 2>&1; then
  installed_node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
fi

if ((installed_node_major < NODE_MAJOR)); then
  echo "Installing Node.js $NODE_MAJOR..."
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | sudo -E bash -
  sudo apt-get install -y nodejs
else
  echo "Compatible Node.js already installed: $(node --version)"
fi

echo "Installed versions:"
node -v
npm -v
git --version
nginx -v

echo "Python: $(python3 --version)"
