#!/bin/bash

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"

if [ -z "$1" ]; then
  echo "Usage: bash deploy-app.sh <config-file>"
  exit 1
fi

CONFIG_INPUT="$1"
CONFIG_FILE="$ROOT_DIR/$CONFIG_INPUT"

if [ ! -f "$CONFIG_FILE" ]; then
  echo "Config file not found: $CONFIG_FILE"
  exit 1
fi

SERVICE_TEMPLATE_FILE="$ROOT_DIR/systemd/SERVICE_TEMPLATE.service"

source "$CONFIG_FILE"

APP_SETUP_SCRIPT="${APP_SETUP_SCRIPT:-}"
ENV_SOURCE_FILE="$ROOT_DIR/$APP_ENV_SOURCE"
GENERATED_SERVICE_FILE="/tmp/$APP_NAME.service"

#################### 

ABS_APP_DIR="$ROOT_DIR/$APP_DIR"
ABS_APP_ENV_FILE="$ROOT_DIR/$APP_ENV_FILE"
CURRENT_USER="$(whoami)"

echo "Deploying $APP_NAME..."
echo "Project root: $ROOT_DIR"
echo "App dir: $ABS_APP_DIR"

mkdir -p "$ROOT_DIR/apps"

if [ ! -d "$ABS_APP_DIR" ]; then
  echo "Cloning repo into $ABS_APP_DIR..."
  git clone -b "$APP_REPO_BRANCH" "$APP_REPO_URL" "$ABS_APP_DIR"
else
  echo "Repo already exists. Pulling latest changes..."
  cd "$ABS_APP_DIR"
  git pull origin "$APP_REPO_BRANCH"
fi

if [ -n "$APP_ENV_SOURCE" ]; then
  if [ -f "$ENV_SOURCE_FILE" ]; then
    echo "Copying env file..."
    cp "$ENV_SOURCE_FILE" "$ABS_APP_ENV_FILE"
  else
    echo "Env file not found: $ENV_SOURCE_FILE"
  fi
fi

echo "Running app setup..."

cd "$ABS_APP_DIR"

if [ -n "$APP_SETUP_SCRIPT" ]; then
  if [[ "$APP_SETUP_SCRIPT" == root/* ]]; then
    APP_SETUP_SCRIPT_ABS="$ROOT_DIR/${APP_SETUP_SCRIPT#root/}"
  else
    APP_SETUP_SCRIPT_ABS="$ABS_APP_DIR/$APP_SETUP_SCRIPT"
  fi

  if [ ! -f "$APP_SETUP_SCRIPT_ABS" ]; then
    echo "Setup script not found: $APP_SETUP_SCRIPT_ABS"
    exit 1
  fi

  chmod +x "$APP_SETUP_SCRIPT_ABS"
  bash "$APP_SETUP_SCRIPT_ABS"
else
  echo "No app setup script defined. Using default npm install..."
  npm install
fi

########################3

echo "Generating systemd service..."
sed \
  -e "s|{{APP_NAME}}|$APP_NAME|g" \
  -e "s|{{APP_DIR}}|$ABS_APP_DIR|g" \
  -e "s|{{APP_ENV_FILE}}|$ABS_APP_ENV_FILE|g" \
  -e "s|{{APP_START_COMMAND}}|$APP_START_COMMAND|g" \
  -e "s|{{RUN_USER}}|$CURRENT_USER|g" \
  "$SERVICE_TEMPLATE_FILE" > "$GENERATED_SERVICE_FILE"

echo "Installing systemd service..."
sudo cp "$GENERATED_SERVICE_FILE" "/etc/systemd/system/$APP_NAME.service"

echo "Reloading systemd..."
sudo systemctl daemon-reload

echo "Enabling service..."
sudo systemctl enable "$APP_NAME"

echo "Restarting service..."
sudo systemctl restart "$APP_NAME"

echo "$APP_NAME deployed successfully."