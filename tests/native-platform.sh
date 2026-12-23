#!/usr/bin/env bash
# Exercise the extracted Linux release with no lookup path for other programs.
set -euo pipefail
umask 077
work=$(mktemp -d)
app= gateway= driver=
cleanup() {
    if [[ $gateway ]]; then kill "$gateway" 2>/dev/null || :; wait "$gateway" || :; fi
    if [[ $app ]]; then kill "$app" 2>/dev/null || :; wait "$app" || :; fi
    if [[ $driver ]]; then kill "$driver" 2>/dev/null || :; wait "$driver" || :; fi
    rm -rf "$work"
}
trap cleanup EXIT
browser_test=$(dirname "$(realpath "$0")")/native-platform-browser.mjs
archive=$(realpath "$1")
tar -xzf "$archive" -C "$work"
cd "$work/hum-linux-amd64"
tools=$PWD
cli=(env -i PATH=/nonexistent "$tools/hum")
edge=(env -i PATH=/nonexistent "$tools/hum-edge")
"${cli[@]}" --version
"${cli[@]}" new --native --oncall fresh
cmp fresh/app/src/main.rt incidents/app/src/main.rt
"${cli[@]}" new --native --server --dry-run preview > preview.txt
test ! -e preview
mkdir -m 700 secure state accounts files
key=$tools/secure/keys
"${cli[@]}" account add operator "$key" --roles files,ops > secure/operator
[[ $("${cli[@]}" account list "$key") == 'operator files,ops' ]]
owner=$("${cli[@]}" account id operator "$key")
"${cli[@]}" account add sync "$key" --roles machine-only,ops > secure/robot
if [[ -n ${HUM_BROWSER:-} ]]; then "${cli[@]}" account add responder "$key" > /dev/null; fi
config=$tools/secure/edge.json
cat > "$config" <<JSON
{"port":15417,"backendPort":15418,"keyFile":"$key","probeUser":"operator","identity":{"directory":"$tools/accounts"},"objects":{"directory":"$tools/files"}}
JSON
if "${edge[@]}" invite "$config" sync > secure/forbidden; then exit 1; fi
test ! -s secure/forbidden
"${edge[@]}" invite "$config" operator > secure/invite
cd incidents
# Offline inspection must work before the runtime directories exist.
env -i PATH=/nonexistent HUM_NATIVE_SQLITE="$tools/absent" HUM_NATIVE_KEYS="$tools/absent/keys" \
    "$tools/hum" migrate --manifest | jq -e '.[0].id=="sequence"'
"${cli[@]}" routes --json | jq -e 'any(.[]; .path=="/edge/files" and .method=="GET")'
standalone=(env -i PATH=/nonexistent .hum/bin/app/app)
"${standalone[@]}" routes --json | jq -e 'any(.[]; .path=="/edge/subject")'
"${standalone[@]}" openapi | jq -e '.paths["/api/incidents"].get != null'
"${standalone[@]}" migrate --manifest | jq -e '.[0].id=="sequence"'
# Interoperate in both directions without handing a key to a subprocess.
account=$tools/secure/local
"${standalone[@]}" account add alice "$account" --roles ops,admin > "$tools/secure/key1"
old=$("${cli[@]}" account id alice "$account")
[[ $("${standalone[@]}" account id alice "$account") == "$old" ]]
"${standalone[@]}" account rotate alice "$account" > "$tools/secure/key2"
! cmp -s "$tools/secure/key1" "$tools/secure/key2" || exit 1
[[ $("${cli[@]}" account id alice "$account") == "$old" ]]
"${cli[@]}" account add bob "$account" > /dev/null
"${standalone[@]}" account roles bob "$account" --roles files
[[ $("${standalone[@]}" account list "$account") == $'alice ops,admin\nbob files' ]]
for args in 'add alice' 'rotate missing' 'remove missing'; do
    if "${standalone[@]}" account $args "$account"; then exit 1; fi
done
for roles in 'bad role' $'files\nx' 'same,same' '' 'a,-'; do
    if "${standalone[@]}" account roles alice "$account" --roles "$roles"; then exit 1; fi
done
mkdir "$account.lock"
if "${standalone[@]}" account remove bob "$account"; then exit 1; fi
rmdir "$account.lock"
"${standalone[@]}" account remove alice "$account"
if "${standalone[@]}" account remove bob "$account"; then exit 1; fi
"${standalone[@]}" account add alice "$account" > /dev/null
[[ $("${cli[@]}" account id alice "$account") != "$old" ]]
ln -s "$account" "$account.alias"
if "${standalone[@]}" account rotate bob "$account.alias"; then exit 1; fi
for setting in HUM_NATIVE_KEY=oops HUM_NATIVE_KEYS= HUM_NATIVE_LOGIN=1 HUM_KEYS=private HUM_NATIVE_WORKERS=01 HUM_NATIVE_PG_READERS=1 HUM_NATIVE_SQLITE="$tools/state"; do
    if env -i PATH=/nonexistent "$setting" .hum/bin/app/app serve 15416; then exit 1; fi
    test ! -e "$tools/state/app.sqlite"
done
"${cli[@]}" openapi | jq -e '.paths["/api/incidents"].post.responses["201"] != null'
sql=(env -i PATH=/nonexistent HUM_NATIVE_SQLITE="$tools/state" HUM_NATIVE_KEYS="$key" "$tools/hum")
"${sql[@]}" migrate --manifest | jq -e 'map(.id) | index("events") != null'
"${sql[@]}" migrate --plan | jq -e '.applied==0 and .pending[0].id=="sequence" and (.pending[0].sql | startswith("CREATE TABLE"))'
rc=0; "${sql[@]}" migrate --check || rc=$?
[[ $rc == 2 && ! -e $tools/state/app.sqlite ]]
"${sql[@]}" migrate
 "${sql[@]}" migrate --check
 "${sql[@]}" migrate --plan | jq -e '.applied==5 and .pending==[]'
 mkdir -m 700 "$tools/backups" "$tools/restored"
 # A hosted program can exit successfully without understanding --hum-migrate.
mkdir -p ../fresh/.hum/bin/app
cp /bin/true ../fresh/.hum/bin/app/app
if (cd ../fresh && "${sql[@]}" migrate --check); then exit 1; fi
backend=http://127.0.0.1:15418
base=http://127.0.0.1:15417
http=(curl --silent --show-error --noproxy '*' --max-time 8)
start() {
    "${sql[@]}" serve 15418 & app=$!
    local status
    status=$("${http[@]}" --retry 5 --retry-delay 1 --retry-connrefused -o /dev/null -w '%{http_code}' "$backend/")
    [[ $status == 401 ]]
}
# The isolated driver accepts successive app processes. It does not launch or
# supervise them and does not leak the database path into their environment.
mkdir -m 700 "$tools/channel" "$tools/isolated"
sock=$tools/channel/sqlite
local_db=(env -i PATH=/nonexistent HUM_NATIVE_SQLITE_SOCKET="$sock")
"${local_db[@]}" HUM_NATIVE_SQLITE="$tools/isolated" "$tools/hum-sqlite" listen & driver=$!
for _ in {1..60}; do [[ ! -S $sock ]] || break; sleep .05; done
[[ -S $sock && $(stat -c %a "$sock") == 600 ]]
if "${local_db[@]}" HUM_NATIVE_SQLITE="$tools/isolated" "$tools/hum-sqlite" listen; then exit 1; fi
ln -s "$sock" "$sock.alias"
for bad in HUM_NATIVE_SQLITE_SOCKET="$sock.alias" HUM_NATIVE_PG_PORT=5432 HUM_NATIVE_SQLITE="$tools/state" HUM_NATIVE_PG_SOCKET="$sock"; do
    if "${local_db[@]}" "$bad" .hum/bin/app/app migrate; then exit 1; fi
done
chmod 0755 "$tools/channel"
if "${local_db[@]}" .hum/bin/app/app migrate; then exit 1; fi
chmod 0700 "$tools/channel"
ln -s "$tools/channel" "$tools/alias"
for path in "$tools/alias/sqlite" "$tools/channel/./sqlite" "$tools/channel//sqlite" "$tools/channel/../channel/sqlite"; do
    if env -i PATH=/nonexistent HUM_NATIVE_SQLITE_SOCKET="$path" .hum/bin/app/app migrate; then exit 1; fi
done
test ! -e "$tools/isolated/app.sqlite"
"${local_db[@]}" .hum/bin/app/app migrate
"${local_db[@]}" .hum/bin/app/app migrate --check
"${local_db[@]}" .hum/bin/app/app serve 15416 & app=$!
local_url=http://127.0.0.1:15416/api/incidents
"${http[@]}" -f --retry 5 --retry-delay 1 --retry-connrefused "$local_url" > /dev/null
"${http[@]}" -f --json '{"title":"Separate driver","service":"Queue"}' "$local_url" | jq -e '.id==1'
kill -TERM "$driver"; wait "$driver"; driver=
test ! -e "$sock"
[[ $("${http[@]}" -o /dev/null -w '%{http_code}' "$local_url") == 503 ]]
kill -TERM "$app"; wait "$app" || :; app=
env -i PATH=/nonexistent HUM_NATIVE_SQLITE="$tools/isolated" "$tools/hum" migrate --check
if "${local_db[@]}" HUM_NATIVE_SQLITE="$tools/isolated" "$tools/hum" backup "$tools/backups/conflict"; then exit 1; fi
 start
 if "${sql[@]}" backup "$tools/backups/busy"; then exit 1; fi
 test ! -e "$tools/backups/busy"
 printf 'Authorization: Bearer %s\n' "$(cat "$tools/secure/operator")" > "$tools/secure/header"
 [[ $("${http[@]}" -H "@$tools/secure/header" "$backend/edge/subject") == "$owner" ]]
 printf 'Authorization: Bearer %s\n' "$(cat "$tools/secure/robot")" > "$tools/secure/robot-header"
 for probe in identity subject ready deployment; do
     [[ $("${http[@]}" -H "@$tools/secure/robot-header" -o /dev/null -w '%{http_code}' "$backend/edge/$probe") == 403 ]]
 done
 [[ $("${http[@]}" -H "@$tools/secure/header" -o /dev/null -w '%{http_code}' "$backend/edge/deployment") == 503 ]]
 "${edge[@]}" serve "$config" & gateway=$!
 "${http[@]}" -f --retry 5 --retry-delay 1 --retry-connrefused "$base/readyz"
 post=("${http[@]}" -b "$tools/secure/cookies" -H "Origin: $base" -o "$work/out" -w '%{http_code}')
auth=$base/_hum/edge
# Submit credentials by file, never in a URL, command line or log.
printf 'user=operator&password=long-enough-for-a-test' > "$tools/secure/login"
printf '%s&invite=%s' "$(cat "$tools/secure/login")" "$(cat "$tools/secure/invite")" > "$tools/secure/signup"
[[ $("${post[@]}" --data-binary "@$tools/secure/signup" "$auth/signup") == 303 ]]
[[ $("${post[@]}" -c "$tools/secure/cookies" --data-binary "@$tools/secure/login" "$auth/login") == 303 ]]
[[ $("${post[@]}" --json '{"title":"Queue delayed","service":"Payments"}' "$base/api/incidents") == 201 ]]
jq -e '.id==1 and .revision==1' "$work/out"
transition=$base/api/incidents/1/transition
for code in 200 409; do
    [[ $("${post[@]}" --json '{"action":"acknowledge","revision":1}' "$transition") == "$code" ]]
done
[[ $("${post[@]}" "$base/") == 200 ]]
grep -Fq 'Queue delayed' "$work/out"
head -c 1048576 /dev/urandom > "$work/report"
[[ $("${post[@]}" -F "file=@$work/report" "$auth/files") == 201 ]]
id=$(jq -er 'select(.size==1048576 and .name=="report")|.id' "$work/out")
[[ $("${post[@]}" "$auth/files/$id") == 200 ]]
cmp "$work/report" "$work/out"
if [[ -n ${HUM_BROWSER:-} ]]; then
    "${edge[@]}" invite "$config" responder > "$tools/secure/browser-invite"
    node "$browser_test" "$base" "$tools/secure/browser-invite"
fi
# A failed reload must not displace the active backend or expire the browser.
sed -i 's/"backendPort":15418/"backendPort":15419/' "$config"
kill -HUP "$gateway"
for i in {1..25}; do
    [[ $("${post[@]}" "$auth/metrics") == 200 ]]
    if jq -e '.rejectedSwitches==1' "$work/out" >/dev/null; then break; fi
    sleep 0.1
done
jq -e '.backendPort==15418 and .rejectedSwitches==1 and .switches==0' "$work/out"
kill -TERM "$app"; rc=0; wait "$app" || rc=$?; app=
 [[ $rc == 143 ]]
 [[ $("${post[@]}" "$base/readyz") == 503 ]]
 snapshot=$tools/backups/incidents.hum
 "${sql[@]}" backup "$snapshot"
 if "${sql[@]}" restore "$snapshot"; then exit 1; fi
 sql=(env -i PATH=/nonexistent HUM_NATIVE_SQLITE="$tools/restored" HUM_NATIVE_KEYS="$key" "$tools/hum")
 "${sql[@]}" restore "$snapshot"
 "${sql[@]}" migrate --check
 start
[[ $("${post[@]}" "$base/api/incidents/1") == 200 ]]
jq -e '.incident.revision==2 and (.timeline|map(.actor))==["operator","operator"]' "$work/out"
[[ $("${post[@]}" -d '' "$auth/revoke") == 303 ]]
[[ $("${post[@]}" "$base/api/incidents/1") == 401 ]]
kill -TERM "$gateway";wait "$gateway";gateway=
# Losing the SQLite supervisor must not leave a stale HTTP listener behind.
kill -KILL "$app"; wait "$app" || :; app=
for i in {1..30}; do
    if ! "${http[@]}" -o /dev/null "$backend/" 2>/dev/null; then break; fi
    sleep 0.1
done
if "${http[@]}" -o /dev/null "$backend/" 2>/dev/null; then exit 1; fi
# Rotation retains the password and object owner. Probes must not consume
# the operator's only application request in this fixed window.
"${cli[@]}" account rotate operator "$key" > "$tools/secure/operator"
[[ $("${cli[@]}" account id operator "$key") == "$owner" ]]
printf 'Authorization: Bearer %s\n' "$(cat "$tools/secure/operator")" > "$tools/secure/header"
# A corrupted rotation mapping must not silently assign a new identity.
sidecar=("$key".*.owner)
mv "${sidecar[0]}" "$tools/secure/binding"
ln -s "$tools/secure/binding" "${sidecar[0]}"
if timeout 3 "${sql[@]}" serve 15418; then exit 1; else [[ $? != 124 ]]; fi
mv -f "$tools/secure/binding" "${sidecar[0]}"
sed -i 's/"backendPort":15419/"backendPort":15418/' "$config"
 sql=(env -i PATH=/nonexistent HUM_NATIVE_SQLITE="$tools/state" HUM_NATIVE_KEYS="$key" HUM_NATIVE_RATE_LIMIT=1 "$tools/hum")
 start
 [[ $("${http[@]}" -H "@$tools/secure/header" "$backend/edge/subject") == "$owner" ]]
"${edge[@]}" serve "$config" & gateway=$!
"${http[@]}" -f --retry 5 --retry-delay 1 --retry-connrefused "$base/readyz"
[[ $("${post[@]}" -c "$tools/secure/cookies" --data-binary "@$tools/secure/login" "$auth/login") == 303 ]]
[[ $("${post[@]}" "$auth/files/$id") == 200 ]]
cmp "$work/report" "$work/out"
[[ $("${post[@]}" "$base/") == 429 ]]
"${http[@]}" -f "$base/readyz"
echo 'Shell-free On-call: migration, identity, history, attachments, failure and recovery passed.'
