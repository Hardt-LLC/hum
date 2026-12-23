#!/usr/bin/env bash
# Exercise a complete generator -> server -> source update -> migration cycle.
set -euo pipefail
root=$(pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/hum-relations.XXXXXXXX")
work=$(cd -P -- "$work" && pwd)
pid=''
stop() { if [[ -n $pid ]]; then kill "$pid" 2>/dev/null || :; wait "$pid" || :; pid=''; fi; }
trap 'stop; rm -rf -- "$work"' EXIT
mkdir "$work/bin"
for tool in bash dirname cat mkdir rm rmdir ln sed chmod tar gzip cp mv mktemp docker head awk stat id curl jq cmp od tr wc grep; do
    ln -s "$(type -P "$tool")" "$work/bin/$tool"
done
if type -P sha256sum >/dev/null; then digest=sha256sum; else digest=shasum; fi
ln -s "$(type -P "$digest")" "$work/bin/$digest"
export PATH="$work/bin"
cd "$work"
cat > first.json <<'JSON'
{"models":[{"name":"projects","fields":["title:text"]},{"name":"tasks","fields":["project:ref:projects","title:text","done:bool"]}]}
JSON
cat > next.json <<'JSON'
{"models":[{"name":"projects","fields":["title:text"]},{"name":"tasks","fields":["project:ref:projects","title:text","done:bool","priority:integer","summary:text"],"defaults":{"priority":-1,"summary":"Editor's \"copy\""},"backfill":{"summary":"title"},"indexes":[["project","done"]]}]}
JSON
refuse() { if "$@" > /dev/null 2>&1; then echo 'Expected the operation to fail' >&2; exit 1; fi; }
models() { "$root/hum" generate models tracker "$1" --native "${@:2}"; }
models first.json --admin --dry-run | grep -F '/tasks/_join/project'
test ! -e tracker
for invalid in '{"models":[],"models":[]}' '{"models":[{"name":"tasks","fields":["x:ref:absent"]}]}' '{"models":[{"name":"t","fields":["id:integer"]}]}' ; do
    printf '%s\n' "$invalid" > invalid.json
    refuse models invalid.json
    test ! -e tracker
done
models first.json --admin --ci
refuse models first.json
cp tracker/app/src/models.rt original
printf '\n// Local API extension\n' >> tracker/app/src/custom_api.rt
cp tracker/app/src/custom_api.rt custom
status=0; models next.json --update --check --plan-json > plan || status=$?
[[ $status = 2 ]]
jq -e '.pending and (.migrations|map(.id) == ["add-4-tasks","add-5-tasks","copy-5-tasks","index-1-tasks"])' plan
cmp original tracker/app/src/models.rt
printf '\n// Private change\n' >> tracker/app/src/models.rt
refuse models next.json --update --apply
cp original tracker/app/src/models.rt
mkdir -m 700 auth state sessions
export HUM_NATIVE_KEYS="$work/auth/keys" HUM_NATIVE_SESSION_DIR="$work/sessions" HUM_NATIVE_SESSION_TTL=300 HUM_NATIVE_LOGIN=1 HUM_NATIVE_SQLITE="$work/state"
account() { tracker/hum account "$1" "$2" "$HUM_NATIVE_KEYS" "${@:3}"; }
account add admin --roles admin > admin.key
refuse account remove admin
refuse tracker/hum account add user "$work/auth/bad,file"
mkdir "$HUM_NATIVE_KEYS.lock"
: > "$HUM_NATIVE_KEYS.lock/owner-99999999"
refuse account add admin
refuse account roles admin --roles admin,admin
account add guest > guest.key
account roles guest --roles reader
guest_id=$(account id guest)
account rotate guest > new.key
[[ $(account id guest) = "$guest_id" ]]
if cmp -s guest.key new.key; then exit 1; fi
[[ $(tracker/hum account list "$HUM_NATIVE_KEYS") = $'admin admin\nguest reader' ]]
base=http://127.0.0.1:14349
http=(curl --noproxy '*' -sS --max-time 8)
start() {
    tracker/hum serve app 14349 & pid=$!
    "${http[@]}" --retry 20 --retry-connrefused --retry-delay 1 -f "$base/_hum/native/login" -o /dev/null
}
request() {
    local want=$1 path=$2 code
    shift 2; code=$("${http[@]}" -o response -w '%{http_code}' "$base$path" "$@")
    if [[ $code != "$want" ]]; then echo "$path: expected $want, received $code" >&2; cat response >&2; exit 1; fi
}
signed() { request "$1" "$2" -b cookies -H "Origin: $base" "${@:3}"; }
tracker/hum openapi | jq -e '.paths["/tasks/_join/{field}"].get and .paths["/tasks"].post'
tracker/hum migrate
start
request 401 /tasks
for path in / /tasks /admin/tasks /_custom/count /openapi.json; do
    awk '{ print "Authorization: Bearer " $1 }' new.key | request 403 "$path" -H @-
done
awk '{ print "Authorization: Bearer " $1 }' guest.key | request 401 /tasks -H @-
printf 'key=%s' "$(<admin.key)" | request 303 /_hum/native/login -c cookies -H "Origin: $base" --data-binary @-
signed 200 /; grep -Fq '/admin/tasks' response
signed 201 /projects --json '{"title":"Shipping"}'
signed 409 /tasks --json '{"project":9,"title":"Orphan","done":false}'
signed 303 /admin/tasks -d 'title=One+%26+two&project=1&done=false'
signed 201 /tasks --json '{"project":1,"title":"Second","done":true}'
signed 200 '/tasks/_join/project?size=1&project=1'
jq -e '.items[0].item.id == 1 and .items[0].parent.title == "Shipping" and .next_after == 1' response
signed 200 '/tasks?after=1&project=1'; jq -e '.items[0].title == "Second" and .next_after == null' response
signed 400 '/tasks?project=1&project=2'
signed 409 /projects/1 -X DELETE --json '{"revision":1}'
signed 422 /admin/tasks -d 'title=&project=1&done=true'; grep -Fq 'aria-invalid="true"' response
# Preserve API text that the browser normalizes or a form decoder must reject.
signed 201 /tasks --json '{"project":1,"title":"a\u001bb\u008fc\r\nd","done":false}'
signed 200 /admin/tasks/3; grep -Fq 'name="json.title"' response
escaped='json.title=%22a%5Cu001bb%5Cu008fc%5Cr%5Cnd%22'
signed 422 /admin/tasks/3 -d "revision=1&project=1&title=override&$escaped&done=true"
signed 303 /admin/tasks/3 -d "revision=1&project=1&$escaped&done=true"
signed 200 /tasks/3; jq -e '.done and .title == "a\u001bb\u008fc\r\nd"' response
stop
account remove guest
chmod 644 tracker/app/src/models.rt
(umask 077; models next.json --update --apply)
if [[ $OSTYPE = darwin* ]]; then mode=$(stat -f '%Lp' tracker/app/src/models.rt); else mode=$(stat -c '%a' tracker/app/src/models.rt); fi
[[ $mode = 644 ]]
cmp custom tracker/app/src/custom_api.rt
models next.json --update --check --plan-json | jq -e '(.pending|not) and .migrations == []'
refuse models first.json --update --apply
tracker/hum build
tracker/hum migrate --status | grep -F '7 applied, 4 pending.'
tracker/hum migrate
tracker/hum migrate --check
start
signed 200 /tasks/1; jq -e '.priority == -1 and .summary == "One & two" and .revision == 1' response
signed 200 /admin/tasks/1; grep -Fq 'One &amp; two' response
edit='revision=1&title=Updated&project=1&done=true&priority=2&summary=New'
signed 303 /admin/tasks/1 -d "$edit"
signed 409 /admin/tasks/1 -d "$edit"; grep -Fq 'role="alert"' response
signed 409 /admin/tasks/1/delete -d 'revision=1'
signed 200 /tasks/1; jq -e '.revision == 2 and .title == "Updated" and .done' response
signed 303 /admin/tasks/1/delete -d 'revision=2'
signed 404 /tasks/1
signed 303 /_hum/native/logout -X POST
signed 401 /tasks
stop
echo 'Native model, account, session, admin and migration checks passed.'
