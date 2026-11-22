#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

if [[ ! -e /opt/phm/.provisioned ]]; then
  dpkg --configure -a
  apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 update
  apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 install -y curl unzip docker.io
  cli_dir=$(mktemp -d)
  archive=$(mktemp)
  trap 'rm -rf -- "$cli_dir"; rm -f -- "$archive"' EXIT
  curl --fail --silent --show-error --max-time 90 --retry 1 \
    "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-$PHM_AWS_CLI_VERSION.zip" -o "$cli_dir/aws.zip"
  printf '%s  %s\n' "$PHM_AWS_CLI_SHA256" "$cli_dir/aws.zip" | sha256sum --check --status
  unzip -q "$cli_dir/aws.zip" -d "$cli_dir"
  if [[ -x /usr/local/bin/aws ]]; then
    "$cli_dir/aws/install" --update
  else
    "$cli_dir/aws/install"
  fi
  systemctl enable --now docker
  version=$(docker version --format '{{.Server.Version}}')
  if (( ${version%%.*} < 28 )); then
    echo 'Docker Engine 28+ is required' >&2
    exit 1
  fi
  aws --region us-east-1 --no-cli-pager s3 cp "$PHM_BUNDLE" "$archive" --only-show-errors
  mkdir -p /opt/phm
  tar -xzf "$archive" -C /opt/phm
  if [[ -f /opt/phm/company-website.tar ]]; then
    docker load -i /opt/phm/company-website.tar
    rm -- /opt/phm/company-website.tar
  fi
  touch /opt/phm/.provisioned
fi
systemctl start --no-block phm-fixture
