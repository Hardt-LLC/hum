#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
image=hum-service-bench:alpha19
postgres=postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
usage() { echo 'Usage: bench/service/bench.sh {build|run|smoke|wire|clean}' >&2; exit 2; }
[[ $# == 1 ]] || usage
case $1 in
  clean) exec docker image rm "$image" ;;
  build|run|smoke|wire) ;;
  *) usage ;;
esac
arch=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
if [[ $(uname -s)/$(uname -m) != Linux/x86_64 || $arch != linux/amd64 ]]; then
  echo 'Run the hosted benchmark on native x86-64 Linux with a local amd64 Docker Engine.' >&2; exit 1
fi
if [[ $1 == build ]]; then
  # Archive just the locked inputs; never send node_modules, local targets, databases or .git.
  tar -cf - bench/service/{Dockerfile,gin/go.mod,gin/go.sum,gin/main.go,gin/connector/main.go,gin/connector/main_test.go,axum/Cargo.toml,axum/Cargo.lock,axum/src/main.rs,client.mjs,client.test.mjs,rows.mjs} \
    host/*.mjs web/{wire.mjs,hum.js} package{,-lock}.json | docker build --platform linux/amd64 -f bench/service/Dockerfile -t "$image" -
  exec docker pull --platform linux/amd64 "$postgres"
fi
app=$PWD/.hum/bin/bench/service/app/app
[[ -x $app ]] || { echo 'First run: ./hum build bench/service/app' >&2; exit 1; }
baseline=${HUM_BENCH_BASELINE:-}
inferred='' binding_revision=''
if [[ -n $baseline ]]; then
  # A trusted, separately checked out release. Change only the app and host;
  # never import another dependency tree or give it the Docker socket.
  prior=$baseline/.hum/bin/bench/service/app/app
  [[ $baseline = /* && -x $prior && -f $baseline/host/server.mjs ]]
  revision=$(git -C "$baseline" rev-parse HEAD)
  [[ $revision == "$(<bench/service/baseline)" ]] || { echo 'Expected the checkout pinned in bench/service/baseline.' >&2; exit 1; }
  bash bench/service/check-app.sh "$baseline"
  replay=''
  if [[ $1 != wire ]]; then
    reference=${HUM_BENCH_REFERENCE:?Set the absolute path of the checkout pinned in bench/service/reference}
    original=$reference/.hum/bin/bench/service/app/app
    [[ $reference = /* && -x $original && -f $reference/host/server.mjs ]]
    previous=$(git -C "$reference" rev-parse HEAD)
    [[ $previous == "$(<bench/service/reference)" && $previous != "$revision" ]]
    bash bench/service/check-app.sh "$reference" --inferred
    bin=.hum/bin/bench/service/app
    inferred=$PWD/$bin/app-inferred
    [[ -x $inferred && -x $prior-inferred ]] || { echo 'First run: bash bench/service/check-app.sh "$HUM_BENCH_REFERENCE" --build-inferred "$HUM_BENCH_BASELINE"' >&2; exit 1; }
    binding_revision=$(git rev-parse HEAD)
    for root in "$baseline" .; do
      (cd "$root"; { git rev-parse HEAD; sha256sum "$bin/app" "$bin/app-inferred"; } | cmp - "$bin/bindings.sha256")
    done
    printf -v replay ',"reference":"%s","reference_sha256":"%s","inferred_sha256":"%s"' "$previous" \
      "$(sha256sum "$original" | cut -d' ' -f1)" "$(sha256sum "$prior-inferred" | cut -d' ' -f1)"
  fi
  printf '{"type":"baseline","revision":"%s","app_sha256":"%s"%s}\n' "$revision" "$(sha256sum "$prior" | cut -d' ' -f1)" "$replay"
fi
id=$(docker image inspect --format '{{.Id}}' "$image")
rounds=4 clients=8 warm=256 units=2048
if [[ $1 == smoke ]]; then rounds=1 clients=2 warm=2 units=4; fi
# One disposable direct-TCP cluster, with the normal eight competing clients.
# Keep the timed server separate from the untimed throughput run as usual.
if [[ $1 == wire ]]; then rounds=1 clients=8 warm=32 units=128; fi
# DB and driver share CPU 1 so this also works on two-vCPU Linux runners.
common=(--platform linux/amd64 --init --read-only --cap-drop ALL --security-opt no-new-privileges --memory 1g --memory-swap 1g)
dsn=postgresql://bench:bench@127.0.0.1:5432/service?sslmode=disable
pg='' server='' connector='' secrets=''
source bench/service/authenticated.sh
cleanup() {
  if [[ -n $server ]]; then docker rm -fv "$server" >/dev/null || :; fi
  if [[ -n $connector ]]; then docker rm -fv "$connector" >/dev/null || :; fi
  if [[ -n $pg ]]; then docker rm -fv "$pg" >/dev/null || :; fi
  if [[ -n $secrets ]]; then rm -rf -- "$secrets"; fi
}
trap cleanup EXIT
trap 'exit 130' INT; trap 'exit 143' TERM
engine=$(docker version --format '{{.Server.Version}}')
binaries=(-v "$app:/bench/app:ro")
if [[ -n $inferred ]]; then binaries+=(-v "$inferred:/bench/inferred:ro"); fi
docker run --rm -i --network none "${common[@]}" "${binaries[@]}" "$id" \
  node --input-type=module - "$id" "$postgres" "$1" "$rounds" "$clients" "$warm" "$units" "$engine" "$binding_revision" <<'NODE'
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const [image, postgres_image, profile, rounds, clients, warm, units, docker_version, binding_revision] = process.argv.slice(2);
console.log(JSON.stringify({type:'environment', utc:new Date().toISOString(), image, postgres_image, profile, docker_version,
  platform:`${process.platform}/${process.arch}`, node:process.version, pg:JSON.parse(readFileSync('node_modules/pg/package.json')).version,
  rounds:+rounds, clients:+clients, warmup_units:+warm, measured_units:+units, server_cpu:0, database_cpu:1, client_cpu:1,
  server_memory_mib:1024, database_memory_mib:1024, client_memory_mib:1024, writer_connections:1, reader_connections:2,
  hum_pool_writers:[1,4], hum_native_connections:1, hum_native_transport:'unix',
  hum_tcp_workers:8,
  authenticated_connector:{sha256:execFileSync('sha256sum',['pg-connector'],{encoding:'utf8'}).split(' ')[0], cpu:0, memory_mib:1024, sslmode:'verify-full'},
  hum_native_split:{workers:8, writer_connections:1, reader_connections:2, database_transport:'unix'},
  binding_revision:binding_revision || undefined,
  sha256:Object.fromEntries((binding_revision ? ['app','gin','axum','inferred'] : ['app','gin','axum']).map(f => [f,execFileSync('sha256sum',[f],{encoding:'utf8'}).split(' ')[0]])),
  client_sha256:createHash('sha256').update(readFileSync('client.mjs')).digest('hex')}));
NODE
if [[ -n $baseline && $1 != wire ]]; then
  # Check both locks in the actual runtime, then compare the row adapters.
  docker run --rm --network none "${common[@]}" --cpuset-cpus 0 \
    -v "$baseline/host:/bench/prior/host:ro" -v "$baseline/package-lock.json:/bench/prior/package-lock.json:ro" \
    "$id" node rows.mjs prior
fi
names=(hum gin axum hum-tcp)
series_names=(trial authenticated)
if [[ $1 == wire ]]; then names=(hum-tcp); series_names=(trial); fi
run_round() {
  local series=$1 r=$2
  for ((p=0; p<${#names[@]}; p++)); do
    name=${names[(r+p)%${#names[@]}]}
    echo "$series round $((r+1)), position $((p+1)): $name" >&2
    # Fresh anonymous PGDATA on normal Docker storage (fsync and synchronous commits enabled).
    if [[ $series == authenticated ]]; then
      start_auth_db
    else
      pg=$(docker run -d --platform linux/amd64 --network none --cpuset-cpus 1 --memory 1g --memory-swap 1g \
        -v /var/run/postgresql -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 -e POSTGRES_PASSWORD=benchmark "$postgres")
    fi
    ready=false
    for ((n=0; n<60; n++)); do
      if docker exec "$pg" pg_isready -qh 127.0.0.1; then ready=true; break; fi
      [[ $(docker inspect --format '{{.State.Running}}' "$pg") == true ]] || break
      sleep 1
    done
    if [[ $ready != true ]]; then docker logs "$pg" >&2; exit 1; fi
    sql=(docker exec "$pg" psql -X -q -v ON_ERROR_STOP=1 -U postgres)
    url=$dsn
    if [[ $series == authenticated ]]; then
      start_auth_connector
      url=postgresql://bench@127.0.0.1:6432/native?sslmode=disable
    elif [[ $name == hum-tcp ]]; then
      # Only this disposable database, role and IPv4 loopback address may use trust.
      docker exec -u postgres "$pg" sh -ec 'sed -i "1i host native bench 127.0.0.1/32 trust" "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"' >&2
      "${sql[@]}" -c 'CREATE ROLE bench LOGIN' -c 'CREATE DATABASE native OWNER bench' >&2
      url=postgresql://bench@127.0.0.1:5432/native?sslmode=disable
    else
      "${sql[@]}" -c "CREATE ROLE bench LOGIN PASSWORD 'bench'" -c 'CREATE DATABASE service OWNER bench' >&2
    fi
    if [[ $name == hum ]]; then
      args=(node host/server.mjs --port 4317 -- /bench/app)
    elif [[ $name == hum-tcp ]]; then
      port=5432; if [[ $series == authenticated ]]; then port=6432; fi
      args=(/bench/app --hum-native 8 --postgres-tcp "127.0.0.1:$port" 3 --readers 2)
    else
      database=service; if [[ $series == authenticated ]]; then database=native; fi
      "${sql[@]}" -d "$database" -c 'SET ROLE bench' -c 'CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)' >&2
      args=("/bench/$name")
    fi
    measure() {
      local url=$1 writers=$2 position=$3 revision=${4:-} pair=${5:-} comparison=${6:-} worker=$app hash=''
      local shared=("${common[@]}" --network "container:$pg")
      local driver=(-e HUM_DATABASE="$url")
      if [[ $series == authenticated ]]; then
        local audit_socket
        audit_socket=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/run/postgresql"}}{{.Name}}{{end}}{{end}}' "$pg")
        driver=(--user "$(id -u):$(id -g)" -e HUM_BENCH_AUTHENTICATED=1 -v "$secrets/receipts:/audit/receipts:ro"
          --mount "type=volume,src=$audit_socket,dst=/var/run/postgresql,readonly,volume-nocopy")
      fi
      local runtime=(-e HUM_DATABASE="$url" -e HUM_READERS=2 -e HUM_WRITERS="${writers:-1}") label=$name
      if [[ $name == hum-tcp ]]; then runtime=(); fi
      if [[ $position == native || $position == native-split || $position == timing-split || $position == timing-single ]]; then
        local socket
        socket=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/run/postgresql"}}{{.Name}}{{end}}{{end}}' "$pg")
        runtime=(--mount "type=volume,src=$socket,dst=/pg,readonly,volume-nocopy")
        label=hum-native
        if [[ $position == *-split ]]; then label=hum-split; fi
      fi
      if [[ $comparison == baseline-bindings ]]; then
        worker=$prior
        if [[ $revision == inferred ]]; then worker=$prior-inferred; fi
      elif [[ $revision == inferred ]]; then
        worker=$inferred
      elif [[ $revision == reference || ( $comparison == control && $name == hum-tcp ) ]]; then
        worker=$original
        runtime+=(-v "$reference/host:/bench/host:ro")
      elif [[ $revision == baseline || $comparison == control ]]; then
        worker=$prior
        runtime+=(-v "$baseline/host:/bench/host:ro")
      fi
      if [[ -n $comparison ]]; then hash=$(sha256sum "$worker" | cut -d' ' -f1); fi
      server=$(docker run -d "${shared[@]}" --cpuset-cpus 0 -v "$worker:/bench/app:ro" "${runtime[@]}" "$id" "${args[@]}")
      if ! docker run --rm "${shared[@]}" --cpuset-cpus 1 "${driver[@]}" "$id" node client.mjs \
        "$label" "$((r+1))" "$position" "$clients" "$warm" "$units" "$writers" "$revision" "$pair" "$comparison" "$hash"; then
        if [[ -n $connector ]]; then docker logs "$connector" >&2; fi
        docker logs "$server" >&2; docker logs "$pg" >&2; exit 1
      fi
      if [[ $(docker inspect --format '{{.State.Running}}' "$server") != true ]]; then
        docker logs "$server" >&2; exit 1
      fi
      docker rm -fv "$server" >/dev/null; server=''
    }
    measure "$url" '' "$((p+1))"
    if [[ $series == authenticated ]]; then
      [[ $(docker inspect --format '{{.State.Running}}' "$connector") == true ]]
      docker rm -fv "$connector" >/dev/null; connector=''
    elif [[ $name == hum-tcp && -n $baseline && $r -lt 3 ]]; then
      # Never reuse servers, databases or samples, even when comparing one
      # release with itself. The wire probe needs only the scored pair.
      comparisons=('')
      if [[ -n $inferred ]]; then comparisons+=(control replay baseline-bindings bindings); fi
      for comparison in "${comparisons[@]}"; do
        case $comparison in
          '') versions=(baseline candidate) ;;
          control) versions=(A B) ;;
          replay) versions=(reference baseline) ;;
          baseline-bindings|bindings) versions=(inferred typed) ;;
        esac
        db=${comparison:-paired}
        for ((j=0; j<2; j++)); do
          "${sql[@]}" -c "ALTER DATABASE native RENAME TO finished_tcp_${db//-/_}_$j" -c 'CREATE DATABASE native OWNER bench' >&2
          measure "$url" '' tcp "${versions[(j+r)%2]}" "$((j+1))" "$comparison"
        done
      done
    elif [[ $name == hum ]]; then
      # The cross-framework trials above always use the same connection budget.
      # Separately vary just Hum's writer count and alternate the order by round.
      counts=(1 4)
      for ((i=0; i<2; i++)); do
        writers=${counts[(i+r)%2]}
        "${sql[@]}" -c "CREATE DATABASE pool$writers OWNER bench" >&2
        measure "${dsn/service/pool$writers}" "$writers" "$((i+1))"
      done
      # A local Unix socket and one shared connection are a different deployment.
      # Report it separately from the rotated TCP servers.
      "${sql[@]}" -c 'CREATE DATABASE native OWNER bench' >&2
      args=(/bench/app --hum-native 1 --postgres)
      measure "${dsn/service/native}" '' native
      # Same CPU and one-writer/two-reader budget as the hosted, Gin and Axum
      # trials, but over the Unix socket and outside their rotated order.
      "${sql[@]}" -c 'ALTER DATABASE native RENAME TO single_native' -c 'CREATE DATABASE native OWNER bench' >&2
      args=(/bench/app --hum-native 8 --postgres 3 --readers 2)
      measure "${dsn/service/native}" '' native-split
      if [[ -n $baseline && $r -lt 3 ]]; then
        # Matched service pairs on the same runner. The native app has a fixed
        # database name, so rename each finished database out of the way.
        versions=(baseline candidate)
        for transport in hosted native native-split; do
          for ((j=0; j<2; j++)); do
            version=${versions[(j+r)%2]}
            if [[ $transport != hosted ]]; then
              "${sql[@]}" -c "ALTER DATABASE native RENAME TO completed_${transport//-/_}_$j" -c 'CREATE DATABASE native OWNER bench' >&2
              if [[ $transport == native-split ]]; then
                args=(/bench/app --hum-native 8 --postgres 3 --readers 2)
              else
                args=(/bench/app --hum-native 1 --postgres)
              fi
              measure "${dsn/service/native}" '' "$transport" "$version" "$((j+1))"
            else
              "${sql[@]}" -c "CREATE DATABASE paired$j OWNER bench" >&2
              args=(node host/server.mjs --port 4317 -- /bench/app)
              measure "${dsn/service/paired$j}" '' hosted "$version" "$((j+1))"
            fi
          done
        done
        # Replay the prior release pair, then measure the same shipped build twice. Fresh databases,
        # sessions and servers for each half, with the original scenario rotation.
        for comparison in replay control; do
          versions=(reference baseline)
          if [[ $comparison == control ]]; then versions=(A B); fi
          for transport in hosted native; do
            for ((j=0; j<2; j++)); do
              version=${versions[(j+r)%2]}
              db=${comparison}_$j
              if [[ $transport == hosted ]]; then
                "${sql[@]}" -c "CREATE DATABASE $db OWNER bench" >&2
                args=(node host/server.mjs --port 4317 -- /bench/app)
              else
                "${sql[@]}" -c "ALTER DATABASE native RENAME TO before_native_$db" -c 'CREATE DATABASE native OWNER bench' >&2
                db=native
                args=(/bench/app --hum-native 1 --postgres)
              fi
              measure "${dsn/service/$db}" '' "$transport" "$version" "$((j+1))" "$comparison"
            done
          done
        done
      fi
    fi
    # Never add clocks, extra bytes or client parsing to one half of a pair.
    # Run the timed binary separately against another fresh database.
    if [[ $series == trial && ( $name == hum-tcp || $name == hum ) ]]; then
      timed() {
        local mode=$1 db_url=$2
        shift 2
        "${sql[@]}" -c "ALTER DATABASE native RENAME TO before_${mode//-/_}_${2:-0}" -c 'CREATE DATABASE native OWNER bench' >&2
        measure "$db_url" '' "$mode" "$@"
      }
      timed_pair() {
        local j versions=(baseline candidate)
        for ((j=0; j<2; j++)); do timed "$1" "$2" "${versions[(j+r)%2]}" "$((j+1))"; done
      }
      if [[ $name == hum-tcp ]]; then
        args=(/bench/app --hum-native 8 --timing --postgres-tcp 127.0.0.1:5432 3 --readers 2)
        if [[ -n $baseline ]]; then timed_pair timing "$url"; else timed timing "$url"; fi
      else
        args=(/bench/app --hum-native 8 --timing --postgres 3 --readers 2)
        timed timing-split "${dsn/service/native}"
        if [[ -n $baseline ]]; then
          args=(/bench/app --hum-native 1 --timing --postgres)
          timed_pair timing-single "${dsn/service/native}"
        fi
      fi
    fi
    docker rm -fv "$pg" >/dev/null; pg=''
  done
}
for series in "${series_names[@]}"; do
  if [[ $series == authenticated ]]; then init_auth_material; fi
  for ((r=0; r<rounds; r++)); do run_round "$series" "$r"; done
done
