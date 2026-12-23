#!/usr/bin/env bash
# Run in the pinned compiler image with the extracted release mounted at /tools.
set -euo pipefail
work=$(mktemp -d)
pid=
cleanup() {
    if [[ $pid ]]; then kill "$pid" 2>/dev/null || :; wait "$pid" || :; fi
    rm -rf "$work"
}
trap cleanup EXIT
cd "$work"
/tools/hum new --native --server board
cd board
cp app/src/main.rt ../original
/tools/hum dev 15424 > ../log 2>&1 & pid=$!
request() {
    exec 3<>/dev/tcp/127.0.0.1/15424 || return 1
    printf 'GET %s HTTP/1.1\r\nHost: 127.0.0.1:15424\r\nConnection: close\r\n\r\n' "$1" >&3
    cat <&3
    exec 3>&-
}
expect() {
    local deadline=$((SECONDS + ${4:-240}))
    while (( SECONDS < deadline )); do
        if request "$1" > ../response 2>/dev/null && grep -q "^HTTP/1.1 $2 " ../response && grep -Fq "$3" ../response; then return; fi
        if ! kill -0 "$pid" 2>/dev/null; then break; fi
        sleep .2
    done
    cat ../log >&2
    head -c 512 ../response >&2
    exit 1
}
# This fresh workspace has no cached Rattle proofs, even on a warm Bazel volume.
expect / 200 '/tasks' 600
printf '\nfn broken(secret_do_not_echo {\n' >> app/src/main.rt
expect / 503 'Check failed:'
if grep -Fq secret_do_not_echo ../response; then exit 1; fi
# The last good build remains available to offline tools, not to HTTP.
/tools/hum routes --json | grep -F 'tasks' >/dev/null
sed '/app.read("\/", home);/a\    app.read("/revision", |_, _| Response::text(200, "updated after error"));' ../original > ../next
mv ../next app/src/main.rt
expect /revision 200 'updated after error'
kill -TERM "$pid"; wait "$pid"; pid=
if request /revision >/dev/null 2>&1; then exit 1; fi
if compgen -G '.hum/bin/app/.dev-*' >/dev/null; then exit 1; fi
echo 'Checked dev build, private error, edited route and listener shutdown passed.'
