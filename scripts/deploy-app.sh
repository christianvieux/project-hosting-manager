#!/usr/bin/env bash

set -Eeuo pipefail
shopt -u patsub_replacement 2>/dev/null || true

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
CONFIG_DIR="$ROOT_DIR/config"
SERVICE_TEMPLATE_FILE="$ROOT_DIR/systemd/SERVICE_TEMPLATE.service"
SERVICE_START_TIMEOUT="${SERVICE_START_TIMEOUT:-30}"

usage() {
  cat <<'EOF'
Usage:
  bash scripts/deploy-app.sh <config-file> [<config-file> ...]
  bash scripts/deploy-app.sh --all
  bash scripts/deploy-app.sh --check <config-file> [<config-file> ...]
  bash scripts/deploy-app.sh --check --all

Config files may be given as a filename, a path relative to the repository root,
or an absolute path. --check validates and renders configs without changing apps
or system services.
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

wait_for_service_http() {
  local service_name="$1"
  local port="$2"
  local deadline=$((SECONDS + SERVICE_START_TIMEOUT))

  echo "Waiting for $service_name to answer on 127.0.0.1:$port..."
  while ((SECONDS < deadline)); do
    if curl --silent --output /dev/null --max-time 2 "http://127.0.0.1:$port/"; then
      return 0
    fi
    sleep 1
  done

  return 1
}

resolve_config_file() {
  local input="$1"
  local candidate

  if [[ "$input" = /* ]]; then
    candidate="$input"
  elif [[ -f "$ROOT_DIR/$input" ]]; then
    candidate="$ROOT_DIR/$input"
  else
    candidate="$CONFIG_DIR/$input"
  fi

  [[ -f "$candidate" ]] || die "Config file not found: $input"
  (cd "$(dirname "$candidate")" && printf '%s/%s\n' "$PWD" "$(basename "$candidate")")
}

absolute_repo_path() {
  realpath -m -- "$ROOT_DIR/$1"
}

assert_path_within() {
  local path="$1"
  local parent="$2"
  local label="$3"

  case "$path" in
    "$parent"|"$parent"/*) ;;
    *) die "$label must stay inside $parent (got $path)" ;;
  esac
}

escape_systemd_path() {
  local value="$1"
  value="${value//\\/\\x5c}"
  value="${value// /\\x20}"
  value="${value//$'\t'/\\x09}"
  printf '%s' "$value"
}

load_and_validate_config() {
  local config_file="$1"
  local required

  unset APP_NAME APP_HOSTNAME APP_PORT APP_REPO_URL APP_REPO_BRANCH APP_DIR
  unset APP_ENV_FILE APP_ENV_SOURCE APP_SETUP_SCRIPT APP_START_COMMAND APP_RUN_USER

  # Deployment configs are trusted shell assignments kept in this repository.
  # shellcheck disable=SC1090
  source "$config_file"

  for required in APP_NAME APP_HOSTNAME APP_PORT APP_REPO_URL APP_REPO_BRANCH APP_DIR APP_START_COMMAND; do
    [[ -n "${!required:-}" ]] || die "$required is required in $config_file"
  done

  APP_ENV_FILE="${APP_ENV_FILE:-}"
  APP_ENV_SOURCE="${APP_ENV_SOURCE:-}"
  APP_SETUP_SCRIPT="${APP_SETUP_SCRIPT:-}"

  [[ "$APP_NAME" =~ ^[A-Za-z0-9][A-Za-z0-9_.@-]*$ ]] ||
    die "Invalid APP_NAME '$APP_NAME' in $config_file"
  [[ "$APP_HOSTNAME" =~ ^[A-Za-z0-9*._-]+$ ]] ||
    die "Invalid APP_HOSTNAME '$APP_HOSTNAME' in $config_file"
  [[ "$APP_PORT" =~ ^[0-9]+$ ]] && ((APP_PORT >= 1 && APP_PORT <= 65535)) ||
    die "APP_PORT must be between 1 and 65535 in $config_file"
  [[ "$APP_DIR" != /* ]] || die "APP_DIR must be relative to the repository root"

  ABS_APP_DIR="$(absolute_repo_path "$APP_DIR")"
  assert_path_within "$ABS_APP_DIR" "$ROOT_DIR/apps" "APP_DIR"

  ABS_APP_ENV_FILE=""
  ENV_SOURCE_FILE=""
  if [[ -n "$APP_ENV_FILE" || -n "$APP_ENV_SOURCE" ]]; then
    [[ -n "$APP_ENV_FILE" && -n "$APP_ENV_SOURCE" ]] ||
      die "APP_ENV_FILE and APP_ENV_SOURCE must either both be set or both be empty"
    [[ "$APP_ENV_FILE" != /* && "$APP_ENV_SOURCE" != /* ]] ||
      die "APP_ENV_FILE and APP_ENV_SOURCE must be repository-relative paths"

    ABS_APP_ENV_FILE="$(absolute_repo_path "$APP_ENV_FILE")"
    ENV_SOURCE_FILE="$(absolute_repo_path "$APP_ENV_SOURCE")"
    assert_path_within "$ABS_APP_ENV_FILE" "$ABS_APP_DIR" "APP_ENV_FILE"
    assert_path_within "$ENV_SOURCE_FILE" "$ROOT_DIR" "APP_ENV_SOURCE"
    [[ -f "$ENV_SOURCE_FILE" ]] || die "Environment source file not found: $ENV_SOURCE_FILE"
  fi

  if [[ -n "$APP_SETUP_SCRIPT" && "$APP_SETUP_SCRIPT" = /* ]]; then
    die "APP_SETUP_SCRIPT must be relative (use root/... for a repository script)"
  fi

  if [[ -n "${APP_RUN_USER:-}" ]]; then
    RUN_USER="$APP_RUN_USER"
  elif [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != root ]]; then
    RUN_USER="$SUDO_USER"
  else
    RUN_USER="$(id -un)"
  fi

  [[ "$RUN_USER" =~ ^[A-Za-z_][A-Za-z0-9_-]*[$]?$ ]] ||
    die "Invalid service user '$RUN_USER'"

  RENDERED_START_COMMAND="$APP_START_COMMAND"
  RENDERED_START_COMMAND="${RENDERED_START_COMMAND//'{{ROOT_DIR}}'/$ROOT_DIR}"
  RENDERED_START_COMMAND="${RENDERED_START_COMMAND//'{{APP_DIR}}'/$ABS_APP_DIR}"
  RENDERED_START_COMMAND="${RENDERED_START_COMMAND//'{{APP_PORT}}'/$APP_PORT}"

  [[ "$RENDERED_START_COMMAND" != *$'\n'* ]] || die "APP_START_COMMAND cannot contain a newline"
  [[ "$RENDERED_START_COMMAND" != *'{{'* ]] ||
    die "Unresolved placeholder in APP_START_COMMAND: $RENDERED_START_COMMAND"
}

render_service() {
  local output_file="$1"
  local content environment_line systemd_app_dir systemd_env_file

  [[ -f "$SERVICE_TEMPLATE_FILE" ]] || die "Service template not found: $SERVICE_TEMPLATE_FILE"

  systemd_app_dir="$(escape_systemd_path "$ABS_APP_DIR")"
  environment_line=""
  if [[ -n "$ABS_APP_ENV_FILE" ]]; then
    systemd_env_file="$(escape_systemd_path "$ABS_APP_ENV_FILE")"
    environment_line="EnvironmentFile=-$systemd_env_file"
  fi

  content="$(<"$SERVICE_TEMPLATE_FILE")"
  content="${content//'{{APP_NAME}}'/$APP_NAME}"
  content="${content//'{{APP_DIR_SYSTEMD}}'/$systemd_app_dir}"
  content="${content//'{{ENVIRONMENT_FILE_LINE}}'/$environment_line}"
  content="${content//'{{APP_START_COMMAND}}'/$RENDERED_START_COMMAND}"
  content="${content//'{{RUN_USER}}'/$RUN_USER}"

  [[ "$content" != *'{{'* ]] || die "Unresolved placeholder in generated service for $APP_NAME"
  printf '%s\n' "$content" > "$output_file"
}

validate_config_set() {
  local config_file
  local -A seen_names=()
  local -A seen_hostnames=()
  local -A seen_ports=()
  local -A seen_directories=()

  for config_file in "$@"; do
    load_and_validate_config "$config_file"

    [[ "$(basename "$config_file")" == "$APP_NAME.conf" ]] ||
      die "$(basename "$config_file") must match APP_NAME '$APP_NAME'"

    [[ -z "${seen_names[$APP_NAME]:-}" ]] ||
      die "Duplicate name '$APP_NAME' in $(basename "$config_file") and ${seen_names[$APP_NAME]}"
    [[ -z "${seen_hostnames[$APP_HOSTNAME]:-}" ]] ||
      die "Duplicate hostname '$APP_HOSTNAME' in $(basename "$config_file") and ${seen_hostnames[$APP_HOSTNAME]}"
    [[ -z "${seen_ports[$APP_PORT]:-}" ]] ||
      die "Duplicate port '$APP_PORT' in $(basename "$config_file") and ${seen_ports[$APP_PORT]}"
    [[ -z "${seen_directories[$ABS_APP_DIR]:-}" ]] ||
      die "Duplicate app directory '$ABS_APP_DIR' in $(basename "$config_file") and ${seen_directories[$ABS_APP_DIR]}"

    seen_names[$APP_NAME]="$(basename "$config_file")"
    seen_hostnames[$APP_HOSTNAME]="$(basename "$config_file")"
    seen_ports[$APP_PORT]="$(basename "$config_file")"
    seen_directories[$ABS_APP_DIR]="$(basename "$config_file")"
  done
}

run_privileged() {
  if ((EUID == 0)); then
    "$@"
  else
    sudo "$@"
  fi
}

prepare_privileged_access() {
  ((EUID == 0)) && return 0
  command -v sudo >/dev/null 2>&1 || die "sudo is required to install systemd services"
  if ! sudo -n true 2>/dev/null; then
    sudo -v
  fi
}

deploy_config() {
  local config_file="$1"
  local setup_script generated_service target_service target_tmp

  load_and_validate_config "$config_file"

  echo
  echo "Deploying $APP_NAME"
  echo "  Config:  $config_file"
  echo "  App dir: $ABS_APP_DIR"
  echo "  User:    $RUN_USER"

  command -v git >/dev/null 2>&1 || die "git is required"

  mkdir -p "$(dirname "$ABS_APP_DIR")"
  if [[ ! -e "$ABS_APP_DIR" ]]; then
    echo "Cloning $APP_REPO_URL ($APP_REPO_BRANCH)..."
    git clone --branch "$APP_REPO_BRANCH" --single-branch "$APP_REPO_URL" "$ABS_APP_DIR"
  else
    [[ -d "$ABS_APP_DIR/.git" ]] || die "$ABS_APP_DIR exists but is not a Git checkout"
    echo "Updating existing checkout (fast-forward only)..."
    git -C "$ABS_APP_DIR" pull --ff-only origin "$APP_REPO_BRANCH"
  fi

  if [[ -n "$ENV_SOURCE_FILE" ]]; then
    echo "Installing environment file with owner-only permissions..."
    mkdir -p "$(dirname "$ABS_APP_ENV_FILE")"
    install -m 0600 "$ENV_SOURCE_FILE" "$ABS_APP_ENV_FILE"
  fi

  echo "Installing application dependencies..."
  if [[ -n "$APP_SETUP_SCRIPT" ]]; then
    if [[ "$APP_SETUP_SCRIPT" == root/* ]]; then
      setup_script="$(absolute_repo_path "${APP_SETUP_SCRIPT#root/}")"
      assert_path_within "$setup_script" "$ROOT_DIR" "APP_SETUP_SCRIPT"
    else
      setup_script="$(realpath -m -- "$ABS_APP_DIR/$APP_SETUP_SCRIPT")"
      assert_path_within "$setup_script" "$ABS_APP_DIR" "APP_SETUP_SCRIPT"
    fi

    [[ -f "$setup_script" ]] || die "Setup script not found: $setup_script"
    (cd "$ABS_APP_DIR" && bash "$setup_script")
  else
    command -v npm >/dev/null 2>&1 || die "npm is required for the default setup"
    [[ -f "$ABS_APP_DIR/package.json" ]] ||
      die "No APP_SETUP_SCRIPT was set and package.json is missing in $ABS_APP_DIR"
    if [[ -f "$ABS_APP_DIR/package-lock.json" ]]; then
      (cd "$ABS_APP_DIR" && npm ci)
    else
      (cd "$ABS_APP_DIR" && npm install)
    fi
  fi

  generated_service="$(mktemp "${TMPDIR:-/tmp}/${APP_NAME}.XXXXXX.service")"
  render_service "$generated_service"
  target_service="/etc/systemd/system/$APP_NAME.service"
  target_tmp="${target_service}.portfolio-deploy.$$"

  prepare_privileged_access
  command -v systemctl >/dev/null 2>&1 || die "systemctl is required on the deployment host"

  echo "Installing systemd service..."
  run_privileged install -m 0644 "$generated_service" "$target_tmp"
  run_privileged mv -fT "$target_tmp" "$target_service"
  rm -f -- "$generated_service"

  run_privileged systemctl daemon-reload
  run_privileged systemctl enable "$APP_NAME.service"
  if ! run_privileged systemctl restart "$APP_NAME.service"; then
    echo "Service failed to start. Recent status follows:" >&2
    run_privileged systemctl status "$APP_NAME.service" --no-pager --lines=30 || true
    die "$APP_NAME was installed but did not start successfully"
  fi

  if ! wait_for_service_http "$APP_NAME" "$APP_PORT"; then
    echo "Service did not become HTTP-ready within $SERVICE_START_TIMEOUT seconds." >&2
    run_privileged systemctl status "$APP_NAME.service" --no-pager --lines=30 || true
    run_privileged journalctl -u "$APP_NAME.service" --no-pager -n 50 || true
    die "$APP_NAME started but is not reachable on 127.0.0.1:$APP_PORT"
  fi

  echo "$APP_NAME deployed successfully."
}

MODE="deploy"
USE_ALL=false
declare -a CONFIG_INPUTS=()

[[ "$SERVICE_START_TIMEOUT" =~ ^[1-9][0-9]*$ ]] ||
  die "SERVICE_START_TIMEOUT must be a positive number of seconds"

while (($#)); do
  case "$1" in
    --check) MODE="check" ;;
    --all) USE_ALL=true ;;
    -h|--help) usage; exit 0 ;;
    --*) die "Unknown option: $1" ;;
    *) CONFIG_INPUTS+=("$1") ;;
  esac
  shift
done

if [[ "$USE_ALL" == true ]]; then
  ((${#CONFIG_INPUTS[@]} == 0)) || die "Do not combine --all with explicit config files"
  shopt -s nullglob
  for config_file in "$CONFIG_DIR"/*.conf; do
    [[ "$(basename "$config_file")" == "example.conf" ]] || CONFIG_INPUTS+=("$config_file")
  done
  shopt -u nullglob
fi

((${#CONFIG_INPUTS[@]} > 0)) || { usage >&2; exit 1; }

if [[ "$MODE" == "deploy" && EUID -eq 0 && -n "${SUDO_USER:-}" ]]; then
  die "Run this script as your normal login user, not with sudo; it elevates only systemd operations"
fi

if [[ "$MODE" == "deploy" ]]; then
  command -v curl >/dev/null 2>&1 || die "curl is required to verify application readiness"
fi

declare -a CONFIG_FILES=()
for config_input in "${CONFIG_INPUTS[@]}"; do
  CONFIG_FILES+=("$(resolve_config_file "$config_input")")
done

validate_config_set "${CONFIG_FILES[@]}"

if [[ "$MODE" == "check" ]]; then
  for config_file in "${CONFIG_FILES[@]}"; do
    load_and_validate_config "$config_file"
    check_output="$(mktemp "${TMPDIR:-/tmp}/${APP_NAME}.check.XXXXXX.service")"
    render_service "$check_output"
    rm -f -- "$check_output"
    echo "OK: $(basename "$config_file") ($APP_HOSTNAME -> 127.0.0.1:$APP_PORT)"
  done
  exit 0
fi

for config_file in "${CONFIG_FILES[@]}"; do
  deploy_config "$config_file"
done
