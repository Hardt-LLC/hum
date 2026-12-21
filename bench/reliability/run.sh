#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
usage() { echo 'Usage: bash bench/reliability/run.sh {smoke|SECONDS} [CLIENTS] (1..86400 seconds, 1..32 clients)' >&2; exit 2; }
[[ $# -ge 1 && $# -le 2 ]] || usage
seconds=$1 clients=${2:-4}
if [[ $seconds = smoke ]]; then seconds=2; fi
[[ $seconds =~ ^[1-9][0-9]{0,4}$ && $seconds -le 86400 && $clients =~ ^[1-9][0-9]?$ && $clients -le 32 ]] || usage
app=$PWD/.hum/bin/bench/reliability/app/app
[[ -x $app ]] || { echo 'First run: ./hum build bench/reliability/app' >&2; exit 1; }
image=$(docker image inspect -f '{{.Id}}' "${HUM_SERVER_IMAGE:-hum-server:local}")
# Use only the release runtime and bounded fixture. No host port, Docker socket,
# operator data or credentials. --rm also removes this private anonymous volume.
# Rosetta needs a temporary file when the drill inspects child command lines.
exec docker run --rm --init --platform linux/amd64 --pull never --network none --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=8m \
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 \
    --cpus 2 --memory 512m --memory-swap 512m --no-healthcheck \
    --mount type=volume,dst=/var/lib/hum \
    --mount "type=bind,src=$app,dst=/drill-app,readonly" \
    --mount "type=bind,src=$PWD/bench/reliability/drill.mjs,dst=/opt/hum/drill.mjs,readonly" \
    --entrypoint node "$image" /opt/hum/drill.mjs "$seconds" "$clients" "$image"
