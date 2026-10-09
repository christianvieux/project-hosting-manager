#!/usr/bin/env bash

set -Eeuo pipefail

echo "Setting up .NET environment..."

if ! command -v dotnet >/dev/null 2>&1 || ! dotnet --list-sdks | grep -q '^9\.'; then
  echo ".NET 9 SDK not found. Installing it for this net9.0 project..."

  sudo apt-get install -y software-properties-common
  sudo add-apt-repository -y ppa:dotnet/backports
  sudo apt-get update
  sudo apt-get install -y dotnet-sdk-9.0
else
  echo ".NET 9 SDK already installed. Skipping..."
fi

echo "Restoring project dependencies..."
dotnet restore

echo ".NET setup complete."
