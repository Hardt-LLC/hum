#!/usr/bin/env bash
# Run on Linux as a non-root user, with PostgreSQL binaries on PATH.
set -euo pipefail
umask 077
fail() { printf 'native-pg-bridge: %s\n' "$*" >&2; exit 1; }
[[ $# == 1 && $1 == /* && $EUID != 0 ]] || fail 'usage (unprivileged): native-pg-bridge.sh /absolute/path/to/hum-linux-amd64'
root=$(cd "$1" && pwd -P)
app=$root/incidents/.hum/bin/app/app
[[ -x $root/hum-pg && -x $app ]] || fail 'missing packaged helper or prebuilt incidents app'
for program in initdb pg_ctl psql openssl curl timeout; do
    command -v "$program" >/dev/null || fail "missing $program on PATH"
done
work=$(mktemp -d /tmp/hum-pg-test.XXXXXXXX)
data=$work/pgdata
socket=$work/private/db.sock
bridge= service=
cleanup() {
    if [[ -n $service ]]; then kill -TERM "$service" 2>/dev/null || :; wait "$service" 2>/dev/null || :; fi
    if [[ -n $bridge ]]; then kill -TERM "$bridge" 2>/dev/null || :; wait "$bridge" 2>/dev/null || :; fi
    if [[ -f $data/postmaster.pid ]]; then pg_ctl -w -D "$data" -m immediate stop >/dev/null || :; fi
    rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$work"
mkdir -m 700 private admin
# Do not inherit another cluster's client, data or service settings.
for key in ${!PG@}; do unset "$key"; done
port=$((20000 + RANDOM % 10000))
http_port=$((30000 + RANDOM % 10000))
openssl rand -hex 32 >password
openssl rand -hex 32 >incorrect
for ca in ca wrong-ca; do
    openssl req -new -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$ca" \
        -keyout "$ca.key" -out "$ca.crt" >/dev/null 2>&1
done
openssl req -new -newkey rsa:2048 -nodes -subj /CN=bridge-test-server \
    -keyout server.key -out server.csr >/dev/null 2>&1
printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' >extensions
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -set_serial 2 -days 2 \
    -extfile extensions -out server.crt >/dev/null 2>&1
initdb -D "$data" -U postgres --encoding=UTF8 --no-locale --auth-local=trust --auth-host=scram-sha-256 >/dev/null
cat >>"$data/postgresql.conf" <<CONF
listen_addresses = '127.0.0.1'
port = $port
unix_socket_directories = '$work/admin'
password_encryption = 'scram-sha-256'
ssl = on
ssl_cert_file = '$work/server.crt'
ssl_key_file = '$work/server.key'
CONF
# Deliberately allow non-TLS on this isolated loopback instance as a negative control.
printf 'local all postgres trust\nhost hum hum 127.0.0.1/32 scram-sha-256\n' >"$data/pg_hba.conf"
pg_ctl -w -D "$data" -l "$work/pg.log" start >/dev/null
admin=(psql -XAtw -h "$work/admin" -p "$port" -U postgres -v ON_ERROR_STOP=1)
"${admin[@]}" -d postgres -c "DO \$\$ BEGIN EXECUTE format('CREATE ROLE hum LOGIN PASSWORD %L', rtrim(pg_read_file('$work/password'), chr(10))); END \$\$" \
    -c 'CREATE DATABASE hum OWNER hum' >/dev/null
sql() { "${admin[@]}" -d hum -c "$1"; }
helper=(env -i PATH=/nonexistent HUM_NATIVE_PG_SOCKET="$socket" HUM_PG_HOST=127.0.0.1 HUM_PG_PORT="$port"
    HUM_PG_USER=hum HUM_PG_DATABASE=hum HUM_PG_CA_FILE="$work/ca.crt" HUM_PG_PASSWORD_FILE="$work/password"
    PGSERVICE=untrusted PGSERVICEFILE=/nonexistent PGSSLMODE=disable PGCHANNELBINDING=disable)
# A failure must be a rejected login, not a hung helper killed by timeout or invalid setup.
refuse() {
    local rc=0
    timeout 10 "${helper[@]}" "$@" "$root/hum-pg" listen >rejection.log 2>&1 || rc=$?
    [[ $rc == 1 && ! -e $socket ]] && grep -Fq 'upstream connection refused' rejection.log || fail 'upstream was not rejected cleanly'
    if grep -Fq -f password -f incorrect rejection.log; then fail 'credential in diagnostic'; fi
}
refuse HUM_PG_CA_FILE="$work/wrong-ca.crt"
refuse HUM_PG_PASSWORD_FILE="$work/incorrect"
# The server cert has an IP SAN only. A TLS failure must not select the usable alternate.
refuse HUM_PG_HOST=localhost HUM_PG_FALLBACK_HOST=127.0.0.1
# TCP establishment failure, on the other hand, may select the verified alternate.
"${helper[@]}" HUM_PG_HOST=127.0.0.2 HUM_PG_FALLBACK_HOST=127.0.0.1 "$root/hum-pg" listen >bridge.log 2>&1 & bridge=$!
for _ in {1..100}; do [[ ! -S $socket ]] || break; kill -0 "$bridge" 2>/dev/null || fail 'bridge stopped'; sleep .1; done
[[ -S $socket && $(stat -c '%a' "$socket") == 600 ]] || fail 'missing private socket'
if grep -aFq -f password /proc/"$bridge"/{cmdline,environ} bridge.log; then fail 'credential in helper arguments, environment or output'; fi
native=(env -i PATH=/nonexistent HUM_NATIVE_PG_SOCKET="$socket" "$app")
ln -s "$socket" "$socket.alias"
for choice in HUM_NATIVE_PG_SOCKET="$socket.alias" HUM_NATIVE_PG_PORT="$port" HUM_NATIVE_SQLITE="$work/private"; do
    if env -i PATH=/nonexistent HUM_NATIVE_PG_SOCKET="$socket" "$choice" "$app" migrate; then fail 'unsafe or conflicting endpoint accepted'; fi
done
chmod 0660 "$socket"
if "${native[@]}" migrate; then fail 'group-accessible socket accepted'; fi
chmod 0600 "$socket"
rc=0; timeout 15 "${native[@]}" migrate --check >app.log 2>&1 || rc=$?
[[ $rc == 2 ]] || fail 'fresh database did not report pending migrations'
timeout 15 "${native[@]}" migrate >>app.log 2>&1
timeout 15 "${native[@]}" migrate --check >>app.log 2>&1
env -i PATH=/nonexistent HUM_NATIVE_PG_SOCKET="$socket" HUM_NATIVE_PG_POOL=2 HUM_NATIVE_PG_READERS=1 HUM_NATIVE_WORKERS=3 HUM_NATIVE_TIMING=1 \
    "$app" serve "$http_port" >>app.log 2>&1 & service=$!
base=http://127.0.0.1:$http_port
http=(curl -sS --noproxy '*' --max-time 8)
"${http[@]}" -f --retry 5 --retry-delay 1 --retry-connrefused "$base/" >/dev/null
kill -0 "$service" 2>/dev/null || fail 'prebuilt service stopped'
[[ $(sql "SELECT EXISTS (SELECT FROM pg_stat_activity JOIN pg_stat_ssl USING(pid) WHERE datname='hum' AND usename='hum' AND application_name LIKE 'hum-native%' AND ssl AND version IN ('TLSv1.2','TLSv1.3'))") == t ]] || fail 'no verified TLS session'
post() { "${http[@]}" -o "$work/response" -w '%{http_code}' -H 'Content-Type: application/json' --data "$1" "$base/api/incidents"; }
[[ $(post '{"title":"Bridge incident","service":"Queue"}') == 201 ]] || fail 'incident creation failed'
"${http[@]}" -f -D headers "$base/api/incidents" >/dev/null
grep -iq '^Server-Timing: pool;dur=.*sql;dur=.*commit;dur=' headers || fail 'no native timings'
[[ $(sql "SELECT count(DISTINCT application_name) FROM pg_stat_activity WHERE usename='hum' AND application_name IN ('hum-native-writer','hum-native-reader')") == 2 ]] || fail 'split sessions missing'
[[ $(sql "SELECT title||'|'||status FROM oncall_incidents") == 'Bridge incident|open' ]] || fail 'row missing in upstream'
# PostgreSQL sequences survive rollback. Losing a write must not replay its transaction.
sql "CREATE SEQUENCE attempts; GRANT USAGE ON SEQUENCE attempts TO hum;
    CREATE FUNCTION cut_session() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN
      IF nextval('attempts') = 1 THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF; RETURN NEW; END \$\$;
    CREATE TRIGGER cut_session BEFORE INSERT ON oncall_incidents FOR EACH ROW EXECUTE FUNCTION cut_session();" >/dev/null
[[ $(post '{"title":"Disconnected write","service":"Queue"}') == 503 ]] || fail 'lost write was not reported unavailable'
[[ $(sql 'SELECT last_value, is_called, (SELECT count(*) FROM oncall_incidents) FROM attempts') == '1|t|1' ]] || fail 'lost write was replayed'
# A replacement session must validate the socket again, not reuse the startup check.
chmod 0755 private
[[ $(post '{"title":"Unsafe channel","service":"Queue"}') == 503 ]] || fail 'reconnected through an exposed directory'
chmod 0700 private
[[ $(post '{"title":"New request","service":"Queue"}') == 201 ]] || fail 'new request did not recover'
[[ $(sql "SELECT string_agg(title, ',' ORDER BY id) FROM oncall_incidents") == 'Bridge incident,New request' ]] || fail 'unexpected recovery history'
kill -TERM "$service"; wait "$service" || :; service=
kill -TERM "$bridge"; wait "$bridge"; bridge=
[[ ! -e $socket ]] || fail 'socket survived SIGTERM'
if grep -Fq -f password -f incorrect app.log bridge.log; then fail 'credential in process output'; fi
# A password-capable plaintext database is not an acceptable fallback, even with
# valid credentials and ambient libpq settings explicitly requesting plaintext.
printf 'ssl = off\n' >>"$data/postgresql.conf"
pg_ctl -w -D "$data" -m fast -l "$work/pg.log" restart >/dev/null
{ printf '127.0.0.1:%d:hum:hum:' "$port"; cat password; } >pgpass
[[ $(PGPASSFILE="$work/pgpass" PGSSLMODE=disable psql -XAtw -h 127.0.0.1 -p "$port" -U hum -d hum \
    -c 'SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()') == f ]] || fail 'plaintext control login did not succeed'
refuse
printf 'Native PostgreSQL bridge checks passed.\n'
