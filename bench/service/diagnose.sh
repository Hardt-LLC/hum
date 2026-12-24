#!/usr/bin/env bash
# Separate from the scored rotation: sampling changes both database and client load.
set -euo pipefail
cd "$(dirname "$0")/../.."
case ${1:-} in
  smoke) rounds=1 ;;
  measure) rounds=2 ;;
  *) echo 'Usage: bash bench/service/diagnose.sh {smoke|measure} SERVICE_JSONL' >&2; exit 2 ;;
esac
[[ $# == 2 && $(uname -sm) == 'Linux x86_64' && $(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') == linux/amd64 ]]
# Reuse exactly the binaries, client image and PostgreSQL build just measured.
field() { jq -ers "[.[] | select(.type==\"$1\")] | select(length==1) | .[0].$2" "$3"; }
image=$(field environment image "$2")
postgres=$(field environment postgres_image "$2")
[[ $image =~ ^sha256:[a-f0-9]{64}$ && $postgres == postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 ]]
bin=.hum/bin/bench/service/app/app
server='' db=''
cleanup() {
  if [[ $server ]]; then docker rm -fv "$server" >/dev/null; server=''; fi
  if [[ $db ]]; then docker rm -fv "$db" >/dev/null; db=''; fi
}
trap cleanup EXIT
trap 'exit 130' INT; trap 'exit 143' TERM
lanes=(reference baseline inferred typed)
for ((round=1; round<=rounds; round++)); do
  for ((i=0; i<4; i++)); do
    lane=${lanes[round == 1 ? i : 3-i]}
    case $lane in
      reference) file=${HUM_BENCH_REFERENCE:?}/$bin; hash=$(field baseline reference_sha256 "$2") ;;
      baseline) file=${HUM_BENCH_BASELINE:?}/$bin; hash=$(field baseline app_sha256 "$2") ;;
      inferred) file=$PWD/$bin-inferred; hash=$(field environment sha256.inferred "$2") ;;
      typed) file=$PWD/$bin; hash=$(field environment sha256.app "$2") ;;
    esac
    [[ $file == /* && -x $file && $hash == "$(sha256sum "$file" | cut -d' ' -f1)" ]]
    echo "Writer diagnostics round $round: $lane" >&2
    common=(--platform linux/amd64 --memory 1g --memory-swap 1g)
    # No published ports, other networks or persistent data. Only the private
    # loopback clients in this namespace can reach the throwaway cluster.
    db=$(docker run -d "${common[@]}" --network none --cpuset-cpus 1 \
      -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 -e POSTGRES_PASSWORD=benchmark "$postgres" \
      -c listen_addresses=127.0.0.1 -c track_wal_io_timing=on -c wal_sync_method=fdatasync)
    docker exec "$db" timeout 45 sh -ec 'until pg_isready -qh 127.0.0.1 -U postgres; do sleep .1; done'
    docker exec -u postgres "$db" sh -ec 'sed -i "1i host native bench 127.0.0.1/32 trust" "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"' >&2
    docker exec "$db" psql -Xq -U postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE bench LOGIN' -c 'CREATE DATABASE native OWNER bench' \
      -c "SELECT pg_stat_reset_shared('wal')" >&2
    common+=(--network "container:$db" --read-only --cap-drop ALL --security-opt no-new-privileges --user 1000:1000)
    # The listener is PID 1. Share only its private PID namespace so the
    # unprivileged sampler can read each worker's Linux scheduler counters.
    server=$(docker run -d "${common[@]}" --init=false --cpuset-cpus 0 -v "$file:/bench/app:ro" "$image" \
      /bench/app --hum-native 8 --timing --postgres-tcp 127.0.0.1:5432 3 --readers 2)
    docker run --rm "${common[@]}" --cpuset-cpus 1 --pid "container:$server" \
      -v "$PWD/bench/service/diagnose.mjs:/bench/diagnose.mjs:ro" "$image" node diagnose.mjs "$1" "$round" "$((i+1))" "$lane" "$hash"
    cleanup
  done
done
