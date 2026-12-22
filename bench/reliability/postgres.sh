#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
usage() { echo 'Usage: bash bench/reliability/postgres.sh {smoke|SECONDS} [CLIENTS] (1..86400 seconds, 1..32 clients)' >&2; exit 2; }
[[ $# -ge 1 && $# -le 2 ]] || usage
seconds=$1 clients=${2-4}
if [[ $seconds = smoke ]]; then seconds=2; fi
[[ $seconds =~ ^[1-9][0-9]{0,4}$ && $seconds -le 86400 && $clients =~ ^[1-9][0-9]?$ && $clients -le 32 ]] || usage
app=$PWD/.hum/bin/bench/reliability/app/app
[[ -x $app ]] || { echo 'First run: ./hum build bench/reliability/app' >&2; exit 1; }
image=$(docker image inspect -f '{{.Id}}' "${HUM_SERVER_IMAGE:-hum-server:local}")
postgres=postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
runner='' pg=''
cleanup() {
    local status=$?
    if [[ -n $pg ]]; then
        if [[ $status != 0 ]]; then docker logs --tail 24 "$pg" >&2 || :; fi
        docker rm -fv "$pg" >/dev/null || :
    fi
    if [[ -n $runner ]]; then docker rm -fv "$runner" >/dev/null || :; fi
}
trap cleanup EXIT
trap 'exit 130' INT; trap 'exit 143' TERM
# Keep loopback alive across the actual database crash, with no host port, Docker
# socket, operator data or external network accessible to either container.
runner=$(docker create --platform linux/amd64 --pull never --network none --init --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=8m --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --pids-limit 128 --cpus 2 --memory 1g --memory-swap 1g --no-healthcheck \
    --mount type=volume,dst=/var/lib/hum \
    --mount "type=bind,src=$app,dst=/drill-app,readonly" \
    --mount "type=bind,src=$PWD/bench/reliability/postgres.mjs,dst=/opt/hum/host/drill-postgres.mjs,readonly" \
    --entrypoint sleep "$image" infinity)
docker start "$runner" >/dev/null
pg=$(docker create --platform linux/amd64 --network "container:$runner" --memory 512m --memory-swap 512m \
    --mount type=volume,dst=/var/lib/postgresql/data -e POSTGRES_PASSWORD=disposable-admin \
    -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 "$postgres")
docker start "$pg" >/dev/null
for ((i=0; i<60; i++)); do
    if docker exec "$pg" pg_isready -qh 127.0.0.1; then break; fi
    [[ $(docker inspect -f '{{.State.Running}}' "$pg") == true ]] || exit 1
    sleep 1
done
[[ $i -lt 60 ]] || { echo 'Private PostgreSQL did not start.' >&2; exit 1; }
docker exec "$pg" psql -Xq -v ON_ERROR_STOP=1 -U postgres \
    -c "CREATE ROLE drill LOGIN PASSWORD 'disposable'" \
    -c "CREATE ROLE drill_replacement LOGIN PASSWORD 'disposable' IN ROLE drill" \
    -c 'CREATE DATABASE drill OWNER drill' >&2
# The driver reports the precise mutation/recovery boundaries. Only these two
# fixed records can request a container action; the child cannot run Docker.
docker exec "$runner" timeout --kill-after=5s "$((seconds + 150))s" node /opt/hum/host/drill-postgres.mjs "$seconds" "$clients" "$image" "$postgres" |
    while IFS= read -r line; do
        printf '%s\n' "$line"
        case "$line" in
            '{"type":"crash-postgres"}') docker kill "$pg" >/dev/null ;;
            '{"type":"start-postgres"}') docker start "$pg" >/dev/null ;;
        esac
    done &
wait "$!"
