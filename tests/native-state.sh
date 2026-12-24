#!/usr/bin/env bash
# Linux: no launcher, system PATH, SQL driver or fixed mounts in the application.
set -euo pipefail
umask 077
board=$PWD/.hum/bin/examples/server/server
counter=$PWD/.hum/bin/examples/native/native
sql=$PWD/.hum/bin/examples/api/api
work=$(mktemp -d /tmp/hum-state.XXXXXXXX)
pid=
stop() { if [[ $pid ]]; then kill -TERM "$pid"; wait "$pid" || :; pid=; fi; }
trap 'stop; rm -rf "$work"' EXIT
cd "$work"
mkdir keys state sessions objects archive recovered
ln -s state alias
bare=(env -i PATH=)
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
backup=$work/archive/board.json
recover=("${bare[@]}" HUM_NATIVE_STORE="$work/recovered" "$board" snapshot)
reject_snapshot() {
    local status=0
    timeout 3 "$@" || status=$?
    [[ $status == 1 ]] || { echo "Expected rejected snapshot command, exit $status" >&2; exit 1; }
}
reject_snapshot "${stored[@]}" "$board" snapshot backup "$backup"
[[ ! -e $backup && ! -e state/snapshot.json && ! -e sessions/sessions.v1 ]]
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
reject_snapshot "${stored[@]}" "$board" snapshot backup "$backup"
[[ ! -e $backup ]]
stop
printf keep > state/other
reject_snapshot "${stored[@]}" "$board" snapshot backup "$backup" 2> source-error
grep -Fq 'Unexpected entry in snapshot backup source' source-error
[[ ! -e $backup && $(< state/other) == keep ]]
rm state/other
"${stored[@]}" "$board" snapshot backup "$backup"
[[ $(stat -c '%a:%h' "$backup") == 600:1 ]]
"${stored[@]}" "$board" snapshot check "$backup"
cp "$backup" original
reject_snapshot "${stored[@]}" "$board" snapshot backup "$backup"
cmp original "$backup"
reject_snapshot "${bare[@]}" "$board" snapshot check "$backup"
reject_snapshot "${bare[@]}" HUM_NATIVE_STORE="$work/alias" "$board" snapshot check "$backup"
reject_snapshot "${stored[@]}" HUM_NATIVE_PG_PORT=5432 "$board" snapshot check "$backup"
reject_snapshot "${stored[@]}" "$counter" snapshot check "$backup"
reject_snapshot "${stored[@]}" "$sql" snapshot check "$backup"
reject_snapshot "${stored[@]}" "$board" snapshot backup "$work/state/backup.json"
reject_snapshot "${stored[@]}" "$board" snapshot backup "$work/keys/backup.json"
reject_snapshot "${stored[@]}" "$board" snapshot backup "$work/sessions/backup.json"
reject_snapshot "${stored[@]}" HUM_NATIVE_UPLOAD_DIR="$work/objects" "$board" snapshot backup "$work/objects/backup.json"
reject_snapshot "${stored[@]}" "$board" snapshot restore "$backup"
cmp <(jq -cj .snapshot "$backup") state/snapshot.json
# A valid digest alone is insufficient. Board::restore rejects version 2;
# an extra field restores but is silently lost by Board::snapshot.
for doc in '{"version":2,"next_id":1,"tasks":[]}' '{"version":1,"next_id":1,"tasks":[],"extra":0}'; do
    digest=$(printf %s "$doc" | sha256sum | cut -d' ' -f1)
    jq -c --arg sum "$digest" --argjson doc "$doc" '.sha256=$sum | .snapshot=$doc' "$backup" > archive/bad.json
    reject_snapshot "${recover[@]}" check "$work/archive/bad.json"
    reject_snapshot "${recover[@]}" restore "$work/archive/bad.json"
    reject_snapshot "${recover[@]}" ensure "$work/archive/bad.json"
done
sed 's/Durable task/Durable mask/' "$backup" > archive/damaged.json
reject_snapshot "${recover[@]}" restore "$work/archive/damaged.json"
cp state/snapshot.json archive/raw.json
reject_snapshot "${recover[@]}" restore "$work/archive/raw.json"
truncate -s 66000 archive/oversized.json
reject_snapshot "${recover[@]}" check "$work/archive/oversized.json"
mkfifo archive/pipe.json
reject_snapshot "${recover[@]}" check "$work/archive/pipe.json"
ln -s board.json archive/alias.json
reject_snapshot "${recover[@]}" restore "$work/archive/alias.json"
ln "$backup" archive/linked.json
reject_snapshot "${recover[@]}" restore "$backup"
rm archive/linked.json
chmod 0644 "$backup"
reject_snapshot "${recover[@]}" check "$backup"
chmod 0400 "$backup"
"${recover[@]}" check "$backup"
reject_snapshot "${recover[@]}" ensure
reject_snapshot "${recover[@]}" ensure "$work/archive/missing.json"
reject_snapshot "${recover[@]}" ensure "$work/archive/alias.json"
[[ -z $(ls -A recovered) ]]
ln -s missing recovered/snapshot.json
reject_snapshot "${recover[@]}" restore "$backup"
[[ -L recovered/snapshot.json && ! -e recovered/missing ]]
rm recovered/snapshot.json
printf 'keep' > recovered/other
reject_snapshot "${recover[@]}" restore "$backup"
[[ $(< recovered/other) == keep && ! -e recovered/snapshot.json ]]
rm recovered/other
printf 'damaged' > recovered/snapshot.json
reject_snapshot "${recover[@]}" backup "$work/archive/unusable.json"
reject_snapshot "${recover[@]}" ensure "$backup"
reject_snapshot "${recover[@]}" restore "$backup"
[[ $(< recovered/snapshot.json) == damaged && ! -e archive/unusable.json ]]
rm recovered/snapshot.json
mkfifo recovered/snapshot.json
reject_snapshot "${recover[@]}" ensure "$backup"
[[ -p recovered/snapshot.json ]]
rm recovered/snapshot.json
ln -s "$work/state/snapshot.json" recovered/snapshot.json
reject_snapshot "${recover[@]}" ensure "$backup"
[[ -L recovered/snapshot.json ]]
rm recovered/snapshot.json
ln state/snapshot.json recovered/snapshot.json
reject_snapshot "${recover[@]}" ensure "$backup"
[[ recovered/snapshot.json -ef state/snapshot.json ]]
rm recovered/snapshot.json
# Two processes cannot both report installing a model in the same fresh store.
"${recover[@]}" restore "$backup" & first=$!
"${recover[@]}" restore "$backup" & second=$!
a=0; b=0; wait "$first" || a=$?; wait "$second" || b=$?
[[ $a:$b == 0:1 || $a:$b == 1:0 ]]
reject_snapshot "${recover[@]}" restore "$backup"
[[ $(stat -c '%a:%h' recovered/snapshot.json) == 600:1 ]]
cmp state/snapshot.json recovered/snapshot.json
# Start a fresh recovery drill. Retry after publication without replacing the file.
rm recovered/snapshot.json
"${recover[@]}" ensure "$backup"
inode=$(stat -c '%d:%i' recovered/snapshot.json)
"${recover[@]}" ensure "$backup"
[[ $(stat -c '%d:%i:%a:%h' recovered/snapshot.json) == "$inode:600:1" ]]
cmp state/snapshot.json recovered/snapshot.json
# Matching bytes never excuse a bad archive, a nonprivate file or extra entries.
reject_snapshot "${recover[@]}" ensure "$work/archive/damaged.json"
chmod 0400 recovered/snapshot.json
reject_snapshot "${recover[@]}" ensure "$backup"
[[ $(stat -c %a recovered/snapshot.json) == 400 ]]
chmod 0600 recovered/snapshot.json
for extra in other snapshot.tmp .hum-snapshot.pending; do
    printf keep > "recovered/$extra"
    reject_snapshot "${recover[@]}" ensure "$backup"
    [[ $(< "recovered/$extra") == keep ]]
    rm "recovered/$extra"
done
[[ $(stat -c '%d:%i' recovered/snapshot.json) == "$inode" ]]
cmp state/snapshot.json recovered/snapshot.json
start "${bare[@]}" HUM_NATIVE_STORE="$work/recovered" "$board"
reject_snapshot "${recover[@]}" ensure "$backup"
"${http[@]}" -f "$base/api/tasks/$id" | jq -e '.title=="Durable task"'
[[ $(status --json '{"title":"After restore"}' "$base/api/tasks") == 201 ]]
[[ $(jq -er .id reply) == $((id + 1)) ]]
reject_snapshot "${recover[@]}" check "$backup"
stop
# A valid store that advanced since backup must never be rolled back.
cp recovered/snapshot.json advanced
inode=$(stat -c '%d:%i' recovered/snapshot.json)
reject_snapshot "${recover[@]}" ensure "$backup"
[[ $(stat -c '%d:%i' recovered/snapshot.json) == "$inode" ]]
cmp advanced recovered/snapshot.json
cmp original "$backup"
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
echo 'Standalone snapshot recovery, sessions, revocation, object bytes, directory isolation and exclusive ownership passed.'
