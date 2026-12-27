#!/usr/bin/env bash
# No accounts, secrets, volumes or caller-selected database reach this driver.
set -euo pipefail
if [[ -n ${HUM_LOCAL_RATTLE+x}${HUM_SANDBOX_RATTLE+x} ]]; then
    driver=${HUM_SANDBOX_SQLITE:-${HOME:?}/.local/share/hum/rattle-3237c1496/bin/hum-sqlite}
    if [[ ! -x $driver && -z ${HUM_SANDBOX_SQLITE+x} ]]; then driver=$(type -P hum-sqlite || :); fi
    if [[ $driver != /* || ! -x $driver || ! -f $driver ]]; then
        echo 'A local Linux preview requires the native hum-sqlite driver. Install the matching toolchain or set HUM_SANDBOX_SQLITE to its absolute path.' >&2
        exit 1
    fi
    if [[ $1 = prepare ]]; then echo local; exit; fi
    [[ $1 = local ]] || exit 2
    if [[ -n ${HUM_SANDBOX_RATTLE+x} ]]; then exec bash host/sandbox.sh sql "$driver" preview; fi
    exec env -i "$driver" preview
fi
if [[ $1 = prepare ]]; then
    image=$(docker build --platform linux/amd64 -q deploy/sqlite)
    [[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
    echo "$image"
    exit
fi
[[ $1 =~ ^sha256:[0-9a-f]{64}$ ]] || exit 2
exec docker run --rm --pull=never --platform linux/amd64 --cap-drop ALL --security-opt no-new-privileges \
    --network none --read-only --pids-limit 32 --memory 256m --user 65534:65534 -i "$1" preview
