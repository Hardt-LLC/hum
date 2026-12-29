#!/usr/bin/env bash
# The installed CLI contains these tools. A standalone source download can
# also build them offline: only the standard library is used.
set -euo pipefail
command=$1; shift
# Older CLIs can hand a project command back to us with HUM_CLI set.
# Do not send a new check option around that loop.
if [[ ! -f host/new-native.sh && ( $command != check || ( -f host/native.sh && -z ${HUM_CLI+x} ) ) ]]; then
    cli=${HUM_CLI:-$(type -P hum || :)}
    if [[ $cli = /* && -x $cli && ! $cli -ef ./hum ]]; then
        exec "$cli" "$command" "$@"
    fi
fi
entry=./cmd
case $command in
    package) module=packages ;;
    check) module=check ;;
    changed) module=check; entry=./cmd/changed ;;
    preview) module=preview ;;
    check-inbox-package) module=preview; set -- "$command" "$@" ;;
    *) exit 2 ;;
esac
check_unavailable() {
    if [[ $command = changed ]]; then
        echo '{"schemaVersion":1,"ok":false,"scope":"none","code":"checker_unavailable","message":"Use Go 1.25+ with writable temporary storage in a complete framework checkout."}'
        exit 2
    fi
    echo '{"schemaVersion":1,"ok":false,"mode":"none","stage":"setup","findings":[{"code":"cli_required","message":"Check could not start.","fix":"Use the installed Hum CLI or Go 1.25+ with writable temporary storage."}]}'
    exit 2
}
if [[ $command = check || $command = changed ]]; then trap check_unavailable ERR; fi
if ! type -P go >/dev/null; then
    if [[ $command = check || $command = changed ]]; then check_unavailable; fi
    echo 'Use the installed Hum CLI on PATH or Go 1.25+ for an independent source download.' >&2
    exit 1
fi
work=$(mktemp -d)
work=$(cd -P -- "$work" && pwd)
trap 'rm -rf -- "$work"' EXIT
GOWORK=off GO111MODULE=on GOTOOLCHAIN=local GOENV=off GOPROXY=off CGO_ENABLED=0 \
    go -C "native/$module" build -mod=readonly -trimpath -buildvcs=false -o "$work/tool" "$entry"
trap - ERR
"$work/tool" "$@" <&0 &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null || :; wait "$pid" || :; if [[ $command = changed || $command = check-inbox-package ]]; then exit 2; fi; exit 0' INT TERM HUP
wait "$pid"
