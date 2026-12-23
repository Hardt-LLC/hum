#!/usr/bin/env bash
# Dedicated, disposable PostgreSQL endpoint: database and role hum, trust on
# isolated loopback, hum.deployment_id=roster-ci. No production DSNs or keys.
set -euo pipefail
umask 077
tools=$(cd -P "$1" && pwd)
work=$(mktemp -d)
active= standby= gateway=
cleanup() {
    for pid in "$gateway" "$standby" "$active"; do
        if [[ $pid ]]; then kill "$pid" 2>/dev/null || :; wait "$pid" || :; fi
    done
    rm -rf "$work"
}
trap cleanup EXIT
cd "$work"
mkdir secure users
keys=$work/secure/keys
config=$work/secure/edge.json
cli=(env -i PATH=/nonexistent "$tools/hum")
edge=(env -i PATH=/nonexistent "$tools/hum-edge")
"${cli[@]}" account add operator "$keys" --roles ops > secure/credential
printf 'Authorization: Bearer %s\n' "$(cat secure/credential)" > secure/header
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' \
    -keyout secure/tls.key -out secure/tls.crt 2>cert.log
cat > "$config" <<JSON
{"port":15420,"backendPort":15421,"keyFile":"$keys","probeUser":"operator","identity":{"directory":"$work/users"},"tls":{"certFile":"$work/secure/tls.crt","keyFile":"$work/secure/tls.key"},"failover":{"standbyPort":15422,"deploymentId":"roster-ci"}}
JSON
"${edge[@]}" invite "$config" operator > secure/code
# No CLI process or shell in either listener: the Rattle binary parses options,
# checks history and speaks the database protocol itself.
app=(env -i PATH=/nonexistent HUM_NATIVE_PG_PORT="$2" HUM_NATIVE_WORKERS=3 HUM_NATIVE_PG_POOL=2 HUM_NATIVE_PG_READERS=1 HUM_NATIVE_KEYS="$keys" "$tools/roster/.hum/bin/app/app")
"${app[@]}" migrate --check
"${app[@]}" serve 15421 & active=$!
"${app[@]}" serve 15422 & standby=$!
http=(curl --noproxy '*' -fsS --max-time 4)
for port in 15421 15422; do
    [[ $("${http[@]}" --retry 8 --retry-connrefused --retry-delay 1 -H @secure/header "http://127.0.0.1:$port/edge/deployment") = roster-ci ]]
done
sed 's/roster-ci/other-deployment/' "$config" > secure/wrong
if timeout 6 "${edge[@]}" serve "$work/secure/wrong"; then exit 1; else [[ $? != 124 ]]; fi
"${edge[@]}" serve "$config" & gateway=$!
base=https://127.0.0.1:15420
auth=$base/_hum/edge
http+=(--cacert secure/tls.crt -H "Origin: $base" -b secure/cookies)
"${http[@]}" --retry 8 --retry-connrefused --retry-delay 1 "$base/readyz"
printf 'user=operator&password=local-integration-passphrase' > secure/login
printf '%s&invite=%s' "$(cat secure/login)" "$(cat secure/code)" > secure/signup
[[ $("${http[@]}" --data-binary @secure/signup -o /dev/null -w '%{http_code}' "$auth/signup") = 303 ]]
[[ $("${http[@]}" -c secure/cookies --data-binary @secure/login -o /dev/null -w '%{http_code}' "$auth/login") = 303 ]]
awk '$4=="TRUE" {secure=1} END {exit !secure}' secure/cookies
id=$("${http[@]}" --json '{"name":"Archive team"}' "$base/api/orgs" | jq -er .id)
"${http[@]}" "$auth/metrics" | jq -e '.backendPort==15421 and .switches==0'
kill -TERM "$active"; wait "$active" || :; active=
# Health polling is read-only and must not trigger a cutover by itself.
deadline=$((SECONDS+24))
until "${http[@]}" "$auth/metrics" 2>/dev/null | jq -e '.backendPort==15422 and .switches==1 and .failover.activeProbeFailures>=3' >/dev/null; do
    (( SECONDS < deadline )) || exit 1
    sleep .25
done
"${http[@]}" "$base/api/orgs/$id" | jq -e '.organization.name=="Archive team"'
"${http[@]}" --json '{"name":"Archive","contact":"Library desk"}' "$base/api/orgs/$id/services" | jq -e '.revision==2'
"${http[@]}" "$base/api/orgs/$id/audit" | jq -e '[.events[].event]==["service.added","organization.created"]'
echo 'TLS trust, deployment mismatch, automatic listener failover, retained session and exact audit history passed.'
