#!/bin/bash

set -e

echo "Setting up .NET environment..."

if ! command -v dotnet >/dev/null 2>&1; then
  echo ".NET not found. Installing SDK..."

  sudo add-apt-repository -y ppa:dotnet/backports
  sudo apt-get update
  sudo apt-get install -y dotnet-sdk-9.0
else
  echo ".NET already installed. Skipping..."
fi

echo "Restoring project dependencies..."
dotnet restore

echo ".NET setup complete."