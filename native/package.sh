#!/usr/bin/env bash
# On a Linux/amd64 release builder, after exporting the site, On-call and Roster.
set -euo pipefail
[[ $(uname -sm) == 'Linux x86_64' ]]
export GOWORK=off GOTOOLCHAIN=local
root=$(pwd -P)
mkdir -p "$1"
out=$(cd -P "$1" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
dist=$stage/hum-linux-amd64
mkdir -p "$stage/deploy/sqlite/cmd" "$stage/native" "$dist/starters" "$dist/licenses"
cp .hum/site/hum-native{,-server,-api,-sql,-jobs,-triage,-fieldnotes,-relay,-oncall,-roster}.tar.gz "$dist/starters/"
cp LICENSE "$dist/"
cp "$(go env GOROOT)/LICENSE" "$dist/licenses/go-LICENSE"
# Build against the same pinned amalgamation and options as the container.
read -r _ checksum source _ < <(grep '^ADD --checksum=sha256:' deploy/sqlite/Dockerfile)
curl --proto '=https' -fsS "$source" -o "$stage/sqlite.tar.gz"
echo "${checksum#--checksum=sha256:}  $stage/sqlite.tar.gz" | sha256sum -c -
cp deploy/sqlite/{go.mod,*.go,driver.c,driver.h} "$stage/deploy/sqlite/"
cp deploy/sqlite/cmd/main.go "$stage/deploy/sqlite/cmd/"
tar -xzf "$stage/sqlite.tar.gz" -C "$stage/deploy/sqlite" --strip-components=1 --wildcards '*/sqlite3.c' '*/sqlite3.h'
cp -R native/{cli,check,packages,preview} "$stage/native/"
(
    cd "$stage/native/cli"
    export CGO_ENABLED=1
    go test -mod=readonly -tags bundled hum/sqlite .
    flags=(-buildvcs=false -mod=readonly -trimpath -tags bundled -ldflags='-s -w -linkmode external -extldflags "-static"')
    go build "${flags[@]}" -o "$dist/hum" .
    go build "${flags[@]}" -o "$dist/hum-sqlite" hum/sqlite/cmd
)
helper() (
    cd "$1"
    export CGO_ENABLED=0
    go build -buildvcs=false -mod=readonly -trimpath -ldflags='-s -w' -o "$dist/$2" .
    go list -deps -mod=readonly -f '{{if and .Module (not .Module.Main) (not .Module.Replace)}}{{.Module.Path}} {{.Module.Version}} {{.Module.Dir}}{{end}}' . | LC_ALL=C sort -u | while read -r name version dir; do
        [[ -n $name ]] || continue
        target=$dist/licenses/$name@$version
        mkdir -p "$target"
        cp "$dir"/LICENSE* "$target/"
        for file in "$dir"/NOTICE*; do if [[ -f $file ]]; then cp "$file" "$target/"; fi; done
    done
)
helper native/edge hum-edge
helper deploy/pg-tunnel hum-pg
for file in hum hum-edge hum-pg hum-sqlite; do
    file "$dist/$file" | grep -F 'statically linked'
done
(
    cd "$dist"
    for app in oncall roster; do
        project=$app
        if [[ $app = oncall ]]; then project=incidents; fi
        env -i PATH=/nonexistent ./hum new --native "--$app" "$project"
        mkdir -p "$project/.hum/bin/app"
        cp "$root/.hum/bin/examples/$app/$app" "$project/.hum/bin/app/app"
        cp "$root/.hum/bin/rattle-licenses.tar.gz" "$project/"
    done
)
tar -czf "$out/hum-linux-amd64.tar.gz" -C "$stage" hum-linux-amd64
(cd "$out" && sha256sum hum-linux-amd64.tar.gz)
