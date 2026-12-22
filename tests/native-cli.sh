#!/usr/bin/env bash
# Run from the checkout. Only the build machine needs Docker on Linux/amd64.
set -euo pipefail
root=$(pwd -P)
mkdir -p "$root/.hum"
work=$(mktemp -d "$root/.hum/native-cli.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/bin" "$work/release"
for tool in bash dirname cat mkdir rm rmdir ln sed chmod tar gzip cp mv mktemp docker head; do
    ln -s "$(type -P "$tool")" "$work/bin/$tool"
done
(
    export PATH="$work/bin"
    cd "$work"
    "$root/hum" new --native --server board
    cd board
    ./hum doctor
    ./hum test
    ./hum routes --json > ../routes.json
    ./hum openapi > ../openapi.json
    mkdir -p .hum/dist
    ln -s "$work/release" .hum/dist/app-linux-amd64.tar.gz
    if ./hum pack; then echo 'Packed into a linked directory.' >&2; exit 1; fi
    test ! -e ../release/package.tar.gz
    rm .hum/dist/app-linux-amd64.tar.gz
    ./hum pack
    tar -xzf .hum/dist/app-linux-amd64.tar.gz -C ../release
    cd ..
    "$root/hum" new --native --triage inbox
    cd inbox
    # No keys or PostgreSQL: introspection must not start the app.
    ./hum routes --json > ../inbox.json
    cd ..
    # A direct router can run a single loop without supporting keyed launches.
    "$root/hum" new --native direct
    cd direct
    cat > app/src/main.rt <<'RT'
#![dialect(Rust)]
use hum::{ApiMethod, ApiOperation, Response, Router};
fn main() -> std::io::Result<()> {
    let mut app = Router::new(());
    app.read("/direct", |_, _| Response::empty(204));
    app.openapi("Direct", "1.0", vec![ApiOperation::new(ApiMethod::Get, "/direct", "Check").response(204, "Ready")]);
    app.run_native()
}
RT
    mkdir ../candidate
    HUM_WATCH_DIR="$work/candidate" ./hum check
    test -x ../candidate/app
    ./hum routes --json > ../direct.json
    ./hum openapi > ../direct-api.json
)
cd "$work"
jq -e 'any(.[]; .method=="GET" and .path=="/direct")' direct.json
jq -e '.paths["/direct"].get.responses["204"].description == "Ready"' direct-api.json
jq -e 'any(.[]; .method == "PATCH" and .path == "/api/tasks/:id") and any(.[]; .path == "/app.css") and all(.[]; .path != "/board/events")' routes.json
jq -e '.paths["/api/tasks/{id}"].patch.responses["200"] and (.paths | has("/board/events") | not)' openapi.json
jq -e 'any(.[]; .method == "POST" and .path == "/api/workspaces/:team/billing/activate")' inbox.json
cd release
test -s LICENSE && test -s rattle-licenses.tar.gz
smoke='set -eu
./app --hum-local 14317 2 &
pid=$!
trap '\''kill "$pid"; wait "$pid" || : '\'' EXIT
url=http://127.0.0.1:14317
curl -fsS --retry 5 --retry-delay 1 --retry-connrefused "$url/openapi.json"
# 14317 is 37ED in /proc/net/tcp. No wildcard listener should exist.
inode=$(awk '\''$2 ~ /:37ED$/ && $4 == "0A" {if ($2 != "0100007F:37ED" || found++) exit 1; print $10} END {if (!found) exit 1}'\'' /proc/net/tcp)
owned=false
for fd in /proc/"$pid"/fd/*; do
    if [ "$(readlink "$fd" || :)" = "socket:[$inode]" ]; then owned=true; break; fi
done
$owned || { echo "The launched app does not own the test listener." >&2; exit 1; }
curl -fsS --json "{\"title\":\"Native release\"}" "$url/api/tasks" >/dev/null
curl -fsS "$url/api/tasks/3" | grep -q "Native release"
curl -fsS "$url/" | grep -q "Native release"'
if [[ $(uname -sm) = 'Linux x86_64' ]]; then
    # Run the unpacked executable without a container or a compiler on PATH.
    PATH=/usr/bin:/bin sh -ec "$smoke" > ../served.json
else
    # A non-Linux developer machine needs a Linux kernel for the same ELF.
    docker run --rm --network none --platform linux/amd64 --cap-drop ALL --security-opt no-new-privileges \
        -v "$PWD:/release:ro" -w /release --entrypoint sh \
        curlimages/curl:8.24.0@sha256:7e4453d5b75226300a567e6b7b865d8c0da503d1550bbf5cd57849d69c8d9d4c \
        -ec "$smoke" > ../served.json
fi
jq -es '.[0] == .[1]' ../served.json ../openapi.json

# Only hand off the archive that passed the loopback and HTTP checks above.
if [[ $# == 1 ]]; then
    cd "$root"
    mkdir -- "$1"
    mv "$work/board/.hum/dist/app-linux-amd64.tar.gz" "$1/hum-board-linux-amd64.tar.gz"
fi
