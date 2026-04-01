#!/bin/bash

set -e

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

if [ ! -f "env/bin/activate" ]; then
  echo "Creating virtual environment..."
  rm -rf env
  python3 -m venv env
else
  echo "Valid virtual environment found. Skipping creation..."
fi

echo "Activating virtual environment..."
source env/bin/activate

echo "Upgrading pip..."
pip install --upgrade pip

echo "Installing dependencies..."
pip install -r requirements.txt

echo "Python setup complete."