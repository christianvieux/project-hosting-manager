#!/bin/bash

set -e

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
npm install

echo "Building frontend..."
npm run build

echo "Frontend setup complete."