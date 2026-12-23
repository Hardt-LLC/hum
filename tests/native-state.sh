#!/usr/bin/env bash
# Linux: no launcher, system PATH, SQL driver or fixed mounts in the application.
set -euo pipefail
umask 077
board=$PWD/.hum/bin/examples/server/server
counter=$PWD/.hum/bin/examples/native/native
work=$(mktemp -d /tmp/hum-state.XXXXXXXX)
pid=
stop() { if [[ $pid ]]; then kill -TERM "$pid"; wait "$pid" || :; pid=; fi; }
trap 'stop; rm -rf "$work"' EXIT
cd "$work"
mkdir keys state sessions objects
ln -s state alias
bare=(env -i PATH=/nonexistent)
key=$work/keys/native
"${bare[@]}" "$board" account add operator "$key" --roles operator,machine-only-reader > keys/operator
"${bare[@]}" "$board" account add robot "$key" --roles machine-only,operator > keys/robot
for user in operator robot; do
    printf 'Authorization: Bearer %s\n' "$(<"keys/$user")" > "keys/$user.header"
done
common=("${bare[@]}" HUM_NATIVE_KEYS="$key" HUM_NATIVE_LOGIN=1 HUM_NATIVE_SESSION_TTL=180 HUM_NATIVE_SESSION_DIR="$work/sessions")
stored=("${common[@]}" HUM_NATIVE_STORE="$work/state" HUM_NATIVE_WORKERS=2)
files=("${common[@]}" HUM_NATIVE_UPLOAD_DIR="$work/objects")
refuse() {
    local status=0
    timeout 3 "$@" serve 15422 || status=$?
    [[ $status == 1 ]] || { echo "Expected rejected launch, exit $status" >&2; exit 1; }
}
for path in state "$work/alias" "$work/./state" "$work/keys" "$work/sessions"; do
    refuse "${common[@]}" HUM_NATIVE_STORE="$path" "$board"
done
chmod 0755 state
refuse "${stored[@]}" "$board"
chmod 0700 state
refuse "${stored[@]}" HUM_NATIVE_PG_PORT=5432 "$board"
refuse "${bare[@]}" HUM_NATIVE_SESSION_DIR="$work/sessions" "$counter"
refuse "${bare[@]}" HUM_NATIVE_UPLOAD_DIR="$work/objects" "$counter"
refuse "${common[@]}" HUM_NATIVE_UPLOAD_DIR="$work/sessions" "$counter"
[[ ! -e sessions/sessions.v1 && ! -e state/snapshot.json ]]
base=http://127.0.0.1:15421
http=(curl --silent --show-error --max-time 5 --noproxy '*')
start() {
    "$@" serve 15421 & pid=$!
    "${http[@]}" --retry 5 --retry-delay 1 --retry-connrefused -f -H @keys/operator.header "$base/" > /dev/null
}
status() { "${http[@]}" -o reply -w '%{http_code}' "$@"; }
session=$base/_hum/native/session
start "${stored[@]}" "$board"
refuse "${bare[@]}" HUM_NATIVE_STORE="$work/state" "$board"
refuse "${common[@]}" "$counter"
[[ $(status -X POST -H @keys/robot.header "$session") == 403 ]]
[[ $(status -X POST -H @keys/operator.header "$session") == 201 ]]
jq -er '"Authorization: Bearer " + .token' reply > keys/session.header
[[ $(status -H @keys/session.header --json '{"title":"Durable task"}' "$base/api/tasks") == 201 ]]
id=$(jq -er .id reply)
stop
[[ $(stat -c %a state/snapshot.json) == 600 && $(stat -c %a sessions/sessions.v1) == 600 ]]
start "${stored[@]}" "$board"
"${http[@]}" -f -H @keys/session.header "$base/api/tasks/$id" | jq -e '.title=="Durable task"'
[[ $(status -H @keys/session.header -X DELETE "$session") == 204 ]]
stop
start "${stored[@]}" "$board"
[[ $(status -H @keys/session.header "$base/") == 401 ]]
stop
# Session stores belong to one application. Start the counter with its own store.
mv sessions old-sessions
mkdir sessions
start "${files[@]}" "$counter"
refuse "${bare[@]}" HUM_NATIVE_KEYS="$key" HUM_NATIVE_UPLOAD_DIR="$work/objects" "$counter"
head -c 65536 /dev/urandom > payload
[[ $(status -H @keys/operator.header -H 'Content-Type: application/octet-stream' --data-binary @payload "$base/api/files") == 201 ]]
blob=$(jq -er 'select(.size==65536) | .id' reply)
stop
cmp payload "objects/hum-$blob.blob"
start "${files[@]}" "$counter"
[[ $(status "$base/api/files/$blob") == 401 ]]
[[ $(status -H @keys/operator.header "$base/api/files/$blob") == 200 ]]
cmp payload reply
stop
echo 'Standalone snapshot, sessions, revocation, object bytes, directory isolation and exclusive ownership passed.'
