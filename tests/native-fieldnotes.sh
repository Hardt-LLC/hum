#!/usr/bin/env bash
# Run inside a generated native Fieldnotes project, with a built app and SQLite companion.
set -euo pipefail
umask 077
hum=${HUM_TEST_CLI:-./hum}
work=$(mktemp -d "${TMPDIR:-/tmp}/hum-journal.XXXXXXXX")
work=$(cd -P "$work" && pwd)
port=${HUM_TEST_PORT:-14354}
base=http://127.0.0.1:$port
pid=
stop() { if [[ $pid ]]; then kill "$pid" 2>/dev/null || :; wait "$pid" || :; pid=; fi; }
trap 'stop; rm -rf -- "$work"' EXIT
mkdir "$work/accounts" "$work/state" "$work/files"
export HUM_NATIVE_KEYS="$work/accounts/keys" HUM_NATIVE_SQLITE="$work/state" HUM_NATIVE_UPLOAD_DIR="$work/files" HUM_NATIVE_LOGIN=1 HUM_NATIVE_SESSION_TTL=300
key() { "$hum" account "$1" "$2" "$HUM_NATIVE_KEYS" "${@:3}"; }
key add alice > "$work/alice"
# Seed post 3 is by the hosted/fixture principal Mara. A native label is not that principal.
key add Mara > "$work/reader"
key add editor --roles moderator > "$work/editor"
reply=$work/reply
http=(curl --noproxy '*' -sS --max-time 5)
start() {
    # A cold SQLite image build precedes the bind. Docker can also accept
    # and then close a connection before the listener in the VM is ready.
    local deadline=$((SECONDS+150)) err
    "$hum" serve app "$port" & pid=$!
    while true; do
        if "${http[@]}" -f "$base/_hum/native/login" -o /dev/null 2>"$work/start"; then return; else err=$?; fi
        case $err in
            7|52|56) if (( SECONDS < deadline )) && kill -0 "$pid" 2>/dev/null; then sleep 0.25; continue; fi ;;
        esac
        cat "$work/start" >&2
        return "$err"
    done
}
request() {
    local want=$1 path=$2 got; shift 2
    got=$("${http[@]}" "$base$path" "$@" -o "$reply" -w '%{http_code}')
    [[ $got == "$want" ]] || { echo "$path: expected $want, got $got" >&2; return 1; }
}
as() { local who=$1; shift; printf 'Authorization: Bearer %s\n' "$(<"$work/$who")" | request "$@" -H @-; }
start
request 401 /api/drafts
printf 'key=%s' "$(<"$work/alice")" | request 303 /_hum/native/login -c "$work/cookies" -H "Origin: $base" --data-binary @-
request 200 / -b "$work/cookies"; grep -Fq 'action="/_hum/native/logout"' "$reply"
as alice 200 /app.css; cmp app/app.css "$reply"
as alice 201 /api/posts --json '{"title":"Low tide","body":"Water marks"}'
id=$(jq -er .id "$reply"); api=/api/posts/$id
as reader 404 "$api"; as reader 403 /api/admin
as reader 403 /api/posts/3 -X PATCH --json '{"title":"Changed","body":"Changed","revision":1}'
as reader 200 /api/drafts; jq -e '.posts == []' "$reply" >/dev/null
as alice 200 /api/drafts; jq -e --argjson id "$id" 'any(.posts[]; .id == $id)' "$reply" >/dev/null
# Invalid image bytes cannot advance the revision. A valid upload can, and remains private.
printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC' | openssl base64 -d -A > "$work/good.png"
printf '<svg/>' > "$work/bad.png"
as alice 422 "$api/image?revision=1" -F "file=@$work/bad.png;type=image/png"
as reader 404 "$api/image?revision=1" -F "file=@$work/good.png;type=image/png"
as alice 303 "/posts/$id/image?revision=1" -F "file=@$work/good.png;type=image/png" -D "$work/headers"
grep -Eiq "^Location: /posts/$id[[:space:]]*$" "$work/headers"
as reader 404 "$api/image"; as alice 200 "$api/image"; cmp "$work/good.png" "$reply"
request 303 /_hum/native/logout -b "$work/cookies" -H "Origin: $base" -X POST
request 401 /desk -b "$work/cookies"
stop; key rotate alice > "$work/alice"; start
as alice 200 "$api" -X PATCH --json '{"title":"Low water","body":"At dusk","revision":2}'
stop; key remove alice; key add alice > "$work/alice"; start
as alice 404 "$api"; as alice 404 "$api/publish" --json '{"revision":3}'
as editor 409 "$api/publish" --json '{"revision":2}'
as editor 200 "$api/publish" --json '{"revision":3}'
as reader 200 "$api/image" -D "$work/headers"; cmp "$work/good.png" "$reply"
grep -Eiq '^Content-Type: image/png[[:space:]]*$' "$work/headers"
grep -Eiq '^Content-Disposition: inline[[:space:]]*$' "$work/headers"
grep -Eiq '^Content-Security-Policy: .*sandbox' "$work/headers"
as reader 201 "$api/comments" --json '{"body":"Saw the same tide."}'
note=$(jq -er .id "$reply")
as reader 403 "/api/admin/comments/$note" -X DELETE
as editor 204 "/api/admin/comments/$note" -X DELETE
