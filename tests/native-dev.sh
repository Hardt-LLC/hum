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
/tools/hum doctor
cp app/src/main.rt ../original
export HUM_BAZEL_SERVER=1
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
# The project launcher and the installed CLI should see one workspace server,
# even after a failed check. Batch mode would stop it on the next edit.
server=$(bash host/bazel.sh info server_pid)
[[ $server =~ ^[1-9][0-9]*$ ]]
printf '\nfn broken(secret_do_not_echo {\n' >> app/src/main.rt
expect / 503 'Check failed:'
if grep -Fq secret_do_not_echo ../response; then exit 1; fi
# The last good build remains available to offline tools, not to HTTP.
/tools/hum routes --json | grep -F 'tasks' >/dev/null
sed '/app.read("\/", home);/a\    app.read("/revision", |_, _| Response::text(200, "updated after error"));' ../original > ../next
mv ../next app/src/main.rt
expect /revision 200 'updated after error'
test "$(bash host/bazel.sh info server_pid)" = "$server"
kill -TERM "$pid"; wait "$pid"; pid=
if request /revision >/dev/null 2>&1; then exit 1; fi
if compgen -G '.hum/bin/app/.dev-*' >/dev/null; then exit 1; fi
echo 'Checked dev build, private error, edited route and listener shutdown passed.'

# The first script inspects the actual board; a later failure must not be
# reported as success, or allow a subsequent script to run.
mkdir -p tests
cat > tests/board.test.sh <<'SH'
set -euo pipefail
"$HUM_TEST_APP" routes --json | grep -F '/revision' >/dev/null
SH
printf 'exit 23\n' > tests/failing.test.sh
printf 'touch ../all-passed\n' > tests/last.test.sh
status=0
/tools/hum test || status=$?
test "$status" -eq 23 && test ! -e ../all-passed || exit 1
rm tests/failing.test.sh
/tools/hum test
test -f ../all-passed
printf 'do not distribute\n' > private-key
mkdir -pm 700 .hum/data
printf 'not a runtime asset\n' > .hum/data/private-state
/tools/hum pack ../board.tar.gz
mkdir ../release
tar -xzf ../board.tar.gz -C ../release
(
    cd ../release
    sha256sum -c SHA256SUMS > /dev/null
    test -s LICENSE && test -s licenses/rattle/NOTICE && test -s licenses/rattle/notices/README.md
    test ! -e private-key && test ! -e .hum
    ./app routes --json | grep -F 'revision' >/dev/null
)
if /tools/hum pack ../board.tar.gz; then echo 'Overwrote archive.' >&2; exit 1; fi
bazel shutdown
echo 'Project scripts, failure status, deployment notices, checksum and executable passed.'
