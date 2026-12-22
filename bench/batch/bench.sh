#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
usage() { echo 'Usage: bash bench/batch/bench.sh {smoke|run}' >&2; exit 2; }
[[ $# == 1 ]] || usage
case $1 in smoke|run) ;; *) usage ;; esac
profile=$1
app=$PWD/.hum/bin/bench/batch/app/app
[[ -x $app ]] || { echo 'First run: ./hum build bench/batch/app' >&2; exit 1; }
postgres=postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
host=$(uname -s)/$(uname -m)
engine=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
version=$(docker version --format '{{.Server.Version}}')
if [[ $profile == run && ( $host != Linux/x86_64 || $engine != linux/amd64 ) ]]; then
    echo 'Measurements require native x86-64 Linux and a local amd64 Docker Engine. Use smoke for emulation.' >&2; exit 1
fi
if command -v sha256sum >/dev/null; then digest=$(sha256sum < "$app"); else digest=$(shasum -a 256 < "$app"); fi
# Send only locked inputs, never application data, .git or the Docker socket.
image=$(tar -cf - package.json package-lock.json bench/batch/{Dockerfile,driver.mjs} bench/service/client.mjs |
    docker build --platform linux/amd64 --quiet -f bench/batch/Dockerfile -)
pg='' runner=''
cleanup() {
    local status=$?
    if [[ -n $runner ]]; then docker rm -fv "$runner" >/dev/null || :; fi
    if [[ -n $pg ]]; then
        if [[ $status != 0 ]]; then docker logs --tail 32 "$pg" >&2 || :; fi
        docker rm -fv "$pg" >/dev/null || :
    fi
}
trap cleanup EXIT
trap 'exit 130' INT; trap 'exit 143' TERM
pg_args=(--platform linux/amd64 --network none --memory 1g --memory-swap 1g)
runner_args=("${pg_args[@]}"); launch=(node)
if [[ $profile == run ]]; then
    pg_args+=(--cpuset-cpus 1); runner_args+=(--cpuset-cpus 0,1); launch=(taskset -c 1 node)
fi
# Both socket and PGDATA are private anonymous volumes. There is no database
# TCP listener, no host mount for socket files and no published HTTP port.
pg=$(docker create "${pg_args[@]}" --mount type=volume,dst=/var/run/postgresql \
    --mount type=volume,dst=/var/lib/postgresql/data \
    --mount "type=bind,src=$PWD/bench/batch/pg_hba.conf,dst=/batch-hba.conf,readonly" \
    -e POSTGRES_PASSWORD=disposable -e POSTGRES_INITDB_ARGS=--auth-local=peer \
    "$postgres" -c listen_addresses= -c hba_file=/batch-hba.conf -c unix_socket_directories=/var/run/postgresql)
docker start "$pg" >/dev/null
for ((i=0; i<60; i++)); do
    # The entrypoint starts a temporary socket server during initdb. Wait for
    # the final server to replace PID 1, not just the existence of its socket.
    if docker exec -u postgres "$pg" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -qh /var/run/postgresql'; then break; fi
    [[ $(docker inspect -f '{{.State.Running}}' "$pg") == true ]] || exit 1
    sleep 1
done
[[ $i -lt 60 ]] || { echo 'Private PostgreSQL did not start.' >&2; exit 1; }
docker exec -u postgres "$pg" psql -Xq -v ON_ERROR_STOP=1 -U postgres \
    -c 'CREATE ROLE bench LOGIN' -c 'CREATE DATABASE native OWNER bench' >&2
socket=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/run/postgresql"}}{{.Name}}{{end}}{{end}}' "$pg")
runner=$(docker create "${runner_args[@]}" --init --read-only \
    --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --user 1000:1000 \
    --mount "type=volume,src=$socket,dst=/pg,readonly,volume-nocopy" \
    --mount "type=bind,src=$app,dst=/app,readonly" "$image" "${launch[@]}" bench/batch/driver.mjs \
    "$profile" "$host" "$engine" "$version" "$image" "$postgres" "${digest%% *}")
docker start -a "$runner"
[[ $(docker inspect -f '{{.State.ExitCode}}' "$runner") == 0 && $(docker inspect -f '{{.State.Running}}' "$pg") == true ]]
