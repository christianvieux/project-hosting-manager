#!/bin/bash
set -euo pipefail
umask 077
if [[ "$(id -u)" != 0 ]]; then exit 1; fi
unit=/etc/systemd/system/phm-company-website.service
drop=/etc/systemd/system/phm-fixture.service.d/90-phm-company.conf
proxy=/opt/phm/company-website-proxy.mjs
fixture_ip=HOST_ADDRESS
rollback() {
  if [[ -f "$drop" ]]; then rm -- "$drop"; fi
  systemctl daemon-reload
  systemctl restart phm-fixture.service
  if [[ -f "$unit" ]]; then systemctl stop phm-company-website.service; rm -- "$unit"; fi
  if [[ -f "$proxy" ]]; then rm -- "$proxy"; fi
  systemctl daemon-reload
  test "$(curl -fsS --max-time 4 "http://$fixture_ip:8080/app")" = 'PHM routing fixture'
}
case '{{ Mode }}' in
  Rollback) rollback; exit ;;
  Install) ;;
  *) exit 2 ;;
esac
test ! -e "$drop"
test ! -e "$unit"
test ! -e "$proxy"
test "$(curl -fsS --max-time 4 "http://$fixture_ip:8080/app")" = 'PHM routing fixture'
work=$(mktemp -d)
configured=false
preview=
finish() {
  rc=$?
  if [[ -n "$preview" ]]; then kill "$preview" 2>/dev/null || true; wait "$preview" 2>/dev/null || true; fi
  rm -rf -- "$work"
  if [[ "$rc" != 0 && "$configured" = true ]]; then rollback || exit 125; fi
  exit "$rc"
}
trap finish EXIT
export AWS_PAGER='' AWS_RETRY_MODE=standard AWS_MAX_ATTEMPTS=2
/usr/local/bin/aws --region us-east-1 --no-cli-pager s3api get-object \
  --bucket 'ARTIFACT_BUCKET' --key 'ARTIFACT_KEY' \
  --expected-bucket-owner 'OWNER_ACCOUNT' "$work/company.tar.gz" >/dev/null
printf '%s  %s\n' 'ARTIFACT_SHA256' "$work/company.tar.gz" | sha256sum --check --status
docker load --input "$work/company.tar.gz" >/dev/null
image='IMAGE_ID'
docker image inspect "$image" | /opt/phm/node -e 'const i=JSON.parse(require("node:fs").readFileSync(0,"utf8"))[0]; if (i.Id!==process.argv[1] || i.Architecture!=="amd64" || i.Config.Labels["org.opencontainers.image.revision"]!=="SOURCE_REVISION") process.exit(1);' "$image"
configured=true
base64 -d > "$work/proxy.mjs" <<'PROXY'
PROXY_CONTENT
PROXY
install -m 0644 "$work/proxy.mjs" "$proxy"
cat > "$work/company.service" <<'UNIT'
[Unit]
Description=PHM company website
Requires=docker.service
After=docker.service
[Service]
ExecStart=/usr/bin/docker run --name phm-company-live --rm --pull never --init --read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --memory 256m --log-driver none --publish 127.0.0.1:3000:3000 --env NODE_ENV=production --env PORT=3000 IMAGE_ID server.js
ExecStop=/usr/bin/docker stop --time 10 phm-company-live
Restart=on-failure
RestartSec=2
TimeoutStopSec=15
UNIT
install -m 0644 "$work/company.service" "$unit"
systemctl daemon-reload
systemctl start phm-company-website.service
PHM_PRIVATE_IP=127.0.0.1 PHM_COMPANY_PROXY_PORT=18080 /opt/phm/node "$proxy" &
preview=$!
for i in {1..15}; do
  if curl -fsS --max-time 2 http://127.0.0.1:18080/__ready >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS --max-time 3 http://127.0.0.1:18080/app > "$work/home"
grep -Fq 'href="/app/staff"' "$work/home"
curl -fsS --max-time 3 http://127.0.0.1:18080/app/css/nav.css >/dev/null
curl -fsS --max-time 3 http://127.0.0.1:18080/app/staff/1 > "$work/staff"
grep -Fq 'Jane Doe' "$work/staff"
install -d -m 0755 "$(dirname "$drop")"
cat > "$work/route.conf" <<'CONF'
[Unit]
Requires=phm-company-website.service
After=phm-company-website.service
[Service]
ExecStart=
ExecStart=/opt/phm/node /opt/phm/company-website-proxy.mjs
CONF
install -m 0644 "$work/route.conf" "$drop"
systemctl daemon-reload
systemctl restart phm-fixture.service
for i in {1..10}; do
  if curl -fsS --max-time 2 "http://$fixture_ip:8080/__ready" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS --max-time 3 "http://$fixture_ip:8080/app" > "$work/public-origin"
grep -Fq 'href="/app/staff"' "$work/public-origin"
echo 'PHM company health and fixture-port cutover verified.'
