#!/bin/bash

set -e

echo "Updating package list..."
sudo apt update

echo "Installing basic packages..."
sudo apt install -y curl git nginx

if ! command -v node >/dev/null 2>&1; then
  echo "Installing Node.js 20..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt install -y nodejs
fi

echo "Installed versions:"
node -v
npm -v
git --version
nginx -v

echo "Checking Python..."

if ! command -v python3 >/dev/null 2>&1; then
  echo "Installing Python3..."
  sudo apt install -y python3 python3-venv python3-pip
else
  echo "Python3 already installed: $(python3 --version)"
fi