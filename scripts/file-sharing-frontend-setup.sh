#!/usr/bin/env bash

set -Eeuo pipefail

echo "Setting up Node frontend..."

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed."
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "npm is not installed."
  exit 1
fi

echo "Installing dependencies..."
if [[ -f package-lock.json ]]; then
  npm ci
else
  npm install
fi

echo "Building frontend..."
npm run build

echo "Frontend setup complete."
