#!/usr/bin/env bash

set -Eeuo pipefail

echo "Setting up Python environment..."

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python3 is not installed. Please install it."
  exit 1
fi

if ! dpkg -s python3-venv >/dev/null 2>&1; then
  echo "python3-venv not found. Installing..."
  sudo apt update
  sudo apt install -y python3-venv
fi

if [[ ! -x "env/bin/python" ]]; then
  if [[ -e env ]]; then
    backup_name="env.invalid.$(date +%Y%m%d%H%M%S)"
    echo "Existing env directory is not a valid virtual environment; moving it to $backup_name"
    mv env "$backup_name"
  fi
  echo "Creating virtual environment..."
  python3 -m venv env
else
  echo "Valid virtual environment found. Skipping creation..."
fi

echo "Upgrading pip..."
env/bin/python -m pip install --upgrade pip

echo "Installing dependencies..."
env/bin/python -m pip install -r requirements.txt

echo "Python setup complete."
