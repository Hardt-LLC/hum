#!/usr/bin/env bash
# Two native HTTP processes, two independent PGDATA volumes. No published ports.
set -euo pipefail
cd "$(dirname "$0")/../.."
usage() { echo 'Usage: bash bench/reliability/failover.sh {smoke|SECONDS_PER_STAGE} (1..3600 seconds per stage)' >&2; exit 2; }
die() { echo "Failover drill: $*" >&2; exit 1; }
[[ $# == 1 ]] || usage
seconds=$1
if [[ $seconds == smoke ]]; then seconds=2; fi
[[ $seconds =~ ^[1-9][0-9]{0,3}$ && $seconds -le 3600 ]] || usage
app=$PWD/.hum/bin/bench/reliability/app/app
[[ -x $app ]] || die 'First run: ./hum build bench/reliability/app'
command -v timeout >/dev/null || die 'GNU timeout is required.'
# Pin all operations, including cleanup, to the same local daemon.
if [[ -n ${DOCKER_CONTEXT:-} || -z ${DOCKER_HOST:-} ]]; then
    endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$(docker context show)")
else
    endpoint=$DOCKER_HOST
fi
[[ $endpoint == unix:///* ]] || die 'Use a local Docker Unix socket.'
limit=60
dock() { timeout -k 5s "${limit}s" docker --host "$endpoint" "$@"; }
postgres=postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
client=curlimages/curl:8.24.0@sha256:7e4453d5b75226300a567e6b7b865d8c0da503d1550bbf5cd57849d69c8d9d4c
umask 077
work=$(mktemp -d)
apps=() counts=() primary='' standby='' verified=0 acknowledged=0
cleanup() {
    local status=$? id
    trap - EXIT
    # Remove socket consumers before the owners of the anonymous volumes.
    for id in "${apps[@]}" "$standby" "$primary"; do
        [[ -n $id ]] || continue
        if (( status != 0 )); then dock logs --tail 20 "$id" >&2 || :; fi
        dock rm -fv "$id" >/dev/null || status=1
    done
    rm -f "$work/a" "$work/b" && rmdir "$work" || status=1
    if (( status == 0 )); then
        printf '{"type":"pass","acknowledgedWrites":%d,"verifiedReceipts":%d}\n' "$acknowledged" "$verified"
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT; trap 'exit 143' TERM

sql() {
    local id=$1; shift
    dock exec -u postgres -e PGOPTIONS='-c statement_timeout=30000' "$id" \
        psql -XqAt -v ON_ERROR_STOP=1 -h /var/run/postgresql -U postgres "$@"
}
await() {
    local id=$1 label=$2 end=$((SECONDS+60)); shift 2
    until "$@" >/dev/null 2>&1; do
        [[ $(dock inspect -f '{{.State.Running}}' "$id") == true ]] || die "$label: container exited"
        (( SECONDS < end )) || die "timed out: $label"
        sleep .25
    done
}
pg_ready() {
    dock exec -u postgres "$1" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -qh /var/run/postgresql'
}
socket_of() {
    local volume
    volume=$(dock inspect -f '{{range .Mounts}}{{if eq .Destination "/var/run/postgresql"}}{{.Name}}{{end}}{{end}}' "$1")
    [[ -n $volume ]] || die 'missing private socket volume'
    printf '%s' "$volume"
}
replicating() {
    [[ $(sql "$primary" -c "SELECT NOT pg_is_in_recovery() AND current_setting('synchronous_commit')='remote_apply'
        AND current_setting('synchronous_standby_names')='drill_standby' AND EXISTS
        (SELECT FROM pg_stat_replication WHERE application_name='drill_standby' AND state='streaming' AND sync_state='sync' AND replay_lsn IS NOT NULL)") == t ]] &&
    [[ $(sql "$standby" -c "SELECT pg_is_in_recovery() AND EXISTS (SELECT FROM pg_stat_wal_receiver WHERE status='streaming')") == t ]]
}
fenced() {
    [[ $(dock inspect -f '{{.State.Status}}:{{.State.ExitCode}}:{{.HostConfig.RestartPolicy.Name}}' "$primary") == exited:137:no ]] || die 'old primary was not fenced'
}

base=http://127.0.0.1:4317/receipt
http() { dock exec "$1" curl -q -sS --noproxy '*' --max-time 8 "${@:2}"; }
app_ready() { [[ $(http "$1" -w ':%{http_code}' "$base/0/0") == '[]:200' ]]; }
start_apps() {
    local socket=$1 id i
    for i in 1 2; do
        # The entry point is the compiled app, not a host or a shell. curl in
        # the same isolated namespace can reach its HTTP listener over loopback.
        id=$(dock create "${isolated[@]}" --read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
            --mount "type=volume,src=$socket,dst=/pg,readonly,volume-nocopy" \
            --mount "type=bind,src=$app,dst=/drill-app,readonly" --entrypoint /drill-app \
            "$client" --hum-native 2 --postgres 1)
        apps+=("$id")
        dock start "$id" >/dev/null
        await "$id" "SQL read through replica $i" app_ready "$id"
    done
}
stop_apps() { dock rm -fv "${apps[@]}" >/dev/null; apps=(); }
lane() {
    # Each lane owns one slot, issues exactly one POST per sequence number,
    # and counts it only after a complete 204. Never retry an uncertain write.
    local limit=$((seconds+20))
    dock exec "$1" sh -ec '
        slot=$1; seconds=$2; base=$3; n=0
        read -r now rest </proc/uptime; end=$((${now%%.*}+seconds))
        while :; do
            seq=$((n+1))
            status=$(curl -q -sS --noproxy "*" --max-time 8 -o /dev/null -w "%{http_code}" \
                -X POST "$base/$slot/$seq") || { echo "Ambiguous POST $slot/$seq; not replaying" >&2; exit 1; }
            [ "$status" = 204 ] || { echo "POST $slot/$seq returned $status" >&2; exit 1; }
            n=$seq
            read -r now rest </proc/uptime; [ "${now%%.*}" -lt "$end" ] || break
        done
        echo "$n"
    ' lane "$2" "$seconds" "$base"
}
load() {
    local stage=$1 first=$((1+${#counts[@]})) pid a b
    lane "${apps[0]}" "$first" > "$work/a" & pid=$!
    lane "${apps[1]}" "$((first+1))" > "$work/b"
    wait "$pid" || die "$stage: first replica failed"
    a=$(<"$work/a"); b=$(<"$work/b")
    [[ $a =~ ^[1-9][0-9]{0,8}$ && $b =~ ^[1-9][0-9]{0,8}$ ]] || die "$stage: missing or invalid acknowledgements"
    counts+=("$a" "$b"); acknowledged=$((acknowledged+a+b))
    printf '{"type":"load","stage":"%s","secondsPerStage":%d,"replicaA":%d,"replicaB":%d}\n' "$stage" "$seconds" "$a" "$b"
}
audit() {
    local stage=$1 values='' i result
    for i in "${!counts[@]}"; do values+="${values:+,}($((i+1)),${counts[i]})"; done
    # n distinct integers bounded by [1,n] are exactly the acknowledged keys.
    # FULL JOIN also detects unexpected slots (including the fenced probes).
    result=$(sql "$standby" -d drill -c "WITH expected(slot,n) AS (VALUES $values), actual AS (
        SELECT slot, count(*) n, count(DISTINCT seq) ids, min(seq) lo, max(seq) hi,
               count(*) FILTER (WHERE writer IS DISTINCT FROM 'drill') wrong_writer FROM receipts GROUP BY slot)
        SELECT coalesce(sum(a.n),0), count(*) FILTER (WHERE e.n IS NULL OR a.n IS NULL OR
            a.n <> e.n OR a.ids <> e.n OR a.lo <> 1 OR a.hi <> e.n OR a.wrong_writer <> 0)
        FROM expected e FULL JOIN actual a USING(slot)")
    [[ $result == "$acknowledged|0" ]] || die "$stage audit: saw rows|invalidSlots=$result; expected $acknowledged|0"
    verified=${result%%|*}
    printf '{"type":"audit","stage":"%s","acknowledgedWrites":%d,"verifiedReceipts":%d,"invalidSlots":0}\n' "$stage" "$acknowledged" "$verified"
}

isolated=(--platform linux/amd64 --network none --restart=no --pids-limit 128 --memory 512m --memory-swap 512m)
pg_volumes=(--mount type=volume,dst=/var/lib/postgresql/data --mount type=volume,dst=/var/run/postgresql)
primary=$(dock create "${isolated[@]}" "${pg_volumes[@]}" -e POSTGRES_PASSWORD=disposable \
    -e POSTGRES_INITDB_ARGS=--auth-local=peer "$postgres" -c listen_addresses= -c synchronous_commit=remote_apply)
dock start "$primary" >/dev/null
await "$primary" 'primary startup' pg_ready "$primary"
sql "$primary" -c 'CREATE ROLE drill LOGIN' -c 'CREATE DATABASE drill OWNER drill' >&2
# Only the disposable app role/database can bypass peer authentication. The
# backup and WAL receiver connect as the postgres OS user over the private socket.
dock exec -u postgres "$primary" sh -ec 'sed -i "1i local drill drill trust" "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"' >&2
upstream=$(socket_of "$primary")
standby=$(dock create "${isolated[@]}" "${pg_volumes[@]}" --user postgres \
    --mount "type=volume,src=$upstream,dst=/upstream,readonly,volume-nocopy" --entrypoint sh "$postgres" -ec '
        pg_basebackup -w --checkpoint=fast -X stream -R -D "$PGDATA" -d "host=/upstream user=postgres application_name=drill_standby"
        chmod 700 "$PGDATA"
        exec postgres -D "$PGDATA" -c listen_addresses= -c synchronous_standby_names= -c synchronous_commit=on
    ')
dock start "$standby" >/dev/null
await "$standby" 'physical standby startup' pg_ready "$standby"
downstream=$(socket_of "$standby")
[[ $upstream != "$downstream" ]] || die 'primary and standby sockets are not independent'
sql "$primary" -c "ALTER SYSTEM SET synchronous_standby_names='drill_standby'" -c 'SELECT pg_reload_conf()' >&2
await "$primary" 'synchronous WAL replay' replicating
printf '{"type":"replication","state":"streaming","syncState":"sync","synchronousCommit":"remote_apply"}\n'
start_apps "$upstream"
load before
replicating || die 'synchronous replication lost before fence'
dock kill --signal KILL "$primary" >/dev/null
fenced
for i in 0 1; do
    [[ $(http "${apps[i]}" -X POST -o /dev/null -w '%{http_code}' "$base/0/$((i+1))") == 503 ]] || die 'old app admitted a write or did not return 503 after fence'
done
printf '{"type":"fence","oldPrimary":"stopped","rejectedWrites":2}\n'
[[ $(sql "$standby" -c 'SELECT pg_is_in_recovery()') == t ]] || die 'standby left recovery before promotion'
audit fenced-standby
stop_apps
fenced
[[ $(sql "$standby" -c 'SELECT pg_promote(true,20)') == t ]] || die 'promotion failed'
[[ $(sql "$standby" -c "SELECT NOT pg_is_in_recovery() AND current_setting('synchronous_standby_names')='' AND current_setting('synchronous_commit')='on'") == t ]] || die 'promoted node is not the expected standalone primary'
printf '{"type":"promotion","inRecovery":false,"cutover":"restart-and-repoint"}\n'
start_apps "$downstream"
load after
stop_apps
fenced
audit promoted-primary
