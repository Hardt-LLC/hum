#!/usr/bin/env bash
# The installed CLI contains these tools. A standalone source download can
# also build them offline: only the standard library is used.
set -euo pipefail
command=$1; shift
if [[ ! -f host/new-native.sh ]]; then
    cli=${HUM_CLI:-$(type -P hum || :)}
    if [[ $cli = /* && -x $cli && ! $cli -ef ./hum ]]; then
        exec "$cli" "$command" "$@"
    fi
fi
case $command in
    package) module=packages ;;
    preview) module=preview ;;
    *) exit 2 ;;
esac
if ! type -P go >/dev/null; then
    echo 'Use the installed Hum CLI on PATH or Go 1.25+ for an independent source download.' >&2
    exit 1
fi
work=$(mktemp -d)
work=$(cd -P -- "$work" && pwd)
trap 'rm -rf -- "$work"' EXIT
GOWORK=off GO111MODULE=on GOTOOLCHAIN=local GOENV=off GOPROXY=off CGO_ENABLED=0 \
    go -C "native/$module" build -mod=readonly -trimpath -buildvcs=false -o "$work/tool" ./cmd
"$work/tool" "$@" <&0 &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null || :; wait "$pid" || :; exit 0' INT TERM HUP
wait "$pid"
