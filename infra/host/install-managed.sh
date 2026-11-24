#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -ne 5 || ! $1 =~ ^phm-prototype-artifact-[a-z0-9-]+$ || ! $2 =~ ^[a-f0-9]{64}$ ||
      ! $3 =~ ^[a-zA-Z0-9_.-]{3,255}$ || ! $4 =~ ^[a-z0-9][a-z0-9.-]+$ ||
      ! $5 =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ || $EUID -ne 0 ]]; then
  echo 'Usage as root: install-managed.sh <bucket> <host bundle SHA-256> <lease table> <public host> <private IPv4>' >&2
  exit 1
fi
bucket=$1
digest=$2
table=$3
host=$4
private_ip=$5
root=/opt/phm-managed
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_PAGER=""
install -d -m 0700 "$root"
exec 9>"$root/install.lock"
flock -n 9
candidate=$(mktemp -d "$root/stage-XXXXXXXX")
env_file=$(mktemp /etc/.phm-managed.XXXXXXXX)
unit=/etc/systemd/system/phm-managed.service
settings=/etc/phm-managed.env
previous=$(readlink "$root/current" || true)
switching=false
recover() {
  code=$?
  if [[ $code -ne 0 && $switching == true ]]; then
    systemctl disable --now phm-managed.service || true
    if [[ -n $previous && -f $candidate/previous-unit && -f $candidate/previous-env ]]; then
      ln -sfn "$previous" "$root/.next"
      mv -Tf "$root/.next" "$root/current"
      install -m 0644 "$candidate/previous-unit" "$unit"
      install -m 0600 "$candidate/previous-env" "$settings"
      systemctl daemon-reload
      systemctl enable --now phm-managed.service || true
    else
      rm -f -- "$root/current" "$unit" "$settings"
      systemctl daemon-reload
    fi
  fi
  rm -rf -- "$candidate"
  rm -f -- "$env_file" "$root/.next"
}
trap recover EXIT

if [[ ! -d "$root/$digest" ]]; then
  timeout 120 aws s3api get-object --bucket "$bucket" --key "host/engine/$digest.tar.gz" \
    --range bytes=0-134217728 "$candidate/bundle" >/dev/null
  printf '%s  %s\n' "$digest" "$candidate/bundle" | sha256sum --check --status
  mkdir "$candidate/release"
  tar --no-same-owner -xzf "$candidate/bundle" -C "$candidate/release"
  "$candidate/release/node" --version
  test -f "$candidate/release/infra/host/managed.ts"
  test -f "$candidate/release/infra/host/phm-managed.service"
  mv -T "$candidate/release" "$root/$digest"
fi
printf '%s\n' "AWS_REGION=us-east-1" "AWS_DEFAULT_REGION=us-east-1" "PHM_ARTIFACT_BUCKET=$bucket" \
  "PHM_LEASE_TABLE=$table" "PHM_PUBLIC_HOST=$host" "PHM_PRIVATE_IP=$private_ip" >"$env_file"
if [[ -n $previous ]]; then
  cp "$unit" "$candidate/previous-unit"
  cp "$settings" "$candidate/previous-env"
fi
systemctl stop phm-managed.service 2>/dev/null || {
  if systemctl is-active --quiet phm-managed.service; then exit 1; fi
}
switching=true
rm -f -- "$root/.next"
ln -s "$digest" "$root/.next"
mv -Tf "$root/.next" "$root/current"
install -m 0644 "$root/$digest/infra/host/phm-managed.service" "$unit"
mv -f -- "$env_file" "$settings"
systemctl daemon-reload
systemctl enable --now phm-managed.service
