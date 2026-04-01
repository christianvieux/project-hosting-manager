#!/bin/bash

set -e

if [ -z "$1" ]; then
  echo "Usage: bash install-nginx-site.sh <site-file>"
  exit 1
fi

SITE_NAME="$1"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_FILE="$ROOT_DIR/nginx/sites-available/$SITE_NAME"
TARGET_FILE="/etc/nginx/conf.d/$SITE_NAME"

if [ ! -f "$SOURCE_FILE" ]; then
  echo "Site file not found: $SOURCE_FILE"
  exit 1
fi

echo "Installing nginx site: $SITE_NAME"
echo "Source: $SOURCE_FILE"

sudo ln -sf "$SOURCE_FILE" "$TARGET_FILE"

echo "Testing nginx config..."
sudo nginx -t

echo "Reloading nginx..."
sudo systemctl reload nginx

echo "$SITE_NAME installed successfully."