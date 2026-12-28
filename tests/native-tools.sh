#!/usr/bin/env bash
# Fast, offline host checks; no Rattle build, Node, registry, browser or Docker.
set -euo pipefail
export GOWORK=off GOPROXY=off GOENV=off GOTOOLCHAIN=local
for module in check preview packages toolchain relay; do
    CGO_ENABLED=0 go -C "native/$module" test -mod=readonly ./...
done
go -C deploy/sqlite test -mod=readonly -run '^TestPreview' .
bash tests/native-sandbox.sh --refusals
work=$(mktemp -d)
work=$(cd -P -- "$work" && pwd)
trap 'rm -rf -- "$work"' EXIT
bash site/build.sh --cli "$work/dist"
cli=$work/dist/hum-$(go env GOOS)-$(go env GOARCH)
bash tests/standalone.sh "$cli"
# A sandboxed compiler's tar output must not publish links, paths outside the
# stage, duplicate executables, or a binary without the accompanying notices.
mkdir -p "$work/source/app"
cd "$work/source"
export COPYFILE_DISABLE=1
printf 'binary' > app/app
printf 'notices' > rattle-licenses.tar.gz
printf 'unrequested' > other
mkdir ../staged
tar -cf - app/app rattle-licenses.tar.gz | "$cli" unpack-build ../staged app
[[ -x ../staged/app/app && $(<../staged/app/app) = binary ]]
refuse() {
    local stage
    stage=$(mktemp -d "$work/reject.XXXXXXXX")
    if tar -cf - "$@" | "$cli" unpack-build "$stage" app 2>"$work/refusal"; then
        echo 'accepted invalid sandbox output' >&2; exit 1
    fi
    grep -q 'build archive' "$work/refusal"
}
refuse app/app
refuse app/app rattle-licenses.tar.gz other
refuse app/app rattle-licenses.tar.gz app/app
rm app/app; ln -s ../other app/app
refuse app/app rattle-licenses.tar.gz
