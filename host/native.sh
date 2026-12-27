#!/usr/bin/env bash
set -euo pipefail
if [[ $1 = doctor ]]; then
    command -v tar >/dev/null || { echo 'Missing tar.' >&2; exit 1; }
    if [[ -n ${HUM_LOCAL_RATTLE+x} ]]; then
        bazel --version >/dev/null 2>&1 || { echo 'Local Bazel unavailable. Check the selected toolchain.' >&2; exit 1; }
        echo 'Local Bazel, Bash and tar available. No Node required.'
        exit
    fi
    if ! engine=$(docker info --format '{{.ServerVersion}} {{.MemTotal}}' 2>/dev/null) ||
            [[ ! $engine =~ ^([0-9]{1,4})\.[^[:space:]]+\ ([0-9]{1,18})$ ]]; then
        echo 'Docker Engine unavailable. Start Docker and check the selected context.' >&2
        exit 1
    fi
    major=${BASH_REMATCH[1]} memory=${BASH_REMATCH[2]}
    echo "Docker Engine $major, Bash and tar available. No Node required."
    if (( 10#$major < 28 )); then echo 'Use Docker Engine 28+ for loopback port isolation.' >&2; exit 1; fi
    if (( 10#$memory < 8589934592 )); then echo 'Allow at least 8 GiB for builds.' >&2; fi
    if docker image inspect "$2" >/dev/null 2>&1; then
        docker run --rm --pull=never --network none --platform linux/amd64 --cap-drop ALL --security-opt no-new-privileges "$2" \
            bash -ec '[[ $(uname -m) = x86_64 ]]' >/dev/null 2>&1 || { echo 'Pinned linux/amd64 toolchain failed to launch.' >&2; exit 1; }
        echo 'Pinned linux/amd64 toolchain launched (build requires AVX2).'
    else
        echo 'The first build downloads the pinned linux/amd64 toolchain. AVX2 required.'
    fi
    exit
fi

# Build separately from the serving process: a failed or superseded compile
# must not publish a new binary, interrupt the old one, or unlock its snapshot.
[[ $1 = watch ]]
package=$2 port=$3
out=$PWD/.hum/bin
mkdir -p "$out/$package"
stage=$(mktemp -d "$out/.watch.XXXXXXXX")
server='' build=''
stop() {
    if [[ -n $server ]]; then
        kill -TERM "$server" 2>/dev/null || :
        wait "$server" || :
        server=''
    fi
}
cleanup() {
    trap '' INT TERM HUP
    if [[ -n $build ]]; then
        # check owns a shell, Docker CLI and tar. The daemon can outlive
        # all three, so also remove the exact container recorded by build.
        kill -TERM -- "-$build" 2>/dev/null || :
        if [[ -s $stage/build.cid ]]; then
            cid=$(<"$stage/build.cid")
            if [[ $cid =~ ^[0-9a-f]{64}$ ]]; then docker rm -f "$cid" >/dev/null 2>&1 || :; fi
        fi
        wait "$build" || :
    fi
    stop
    rm -rf -- "$stage"
}
trap cleanup EXIT
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
# Compare inode and change time as well as names: a save followed by undo
# can leave the same bytes on disk after the compiler saw a different file.
if [[ $OSTYPE = darwin* ]]; then stamp=(-f '%d:%i:%z:%.9Fm:%.9Fc:%N:%Y')
else stamp=(-c '%d:%i:%s:%y:%z:%N'); fi
inputs() {
    # Record the link itself and the target of a linked file. Do not walk
    # linked directories or read device and FIFO contents.
    local inputs=("$package" lib hum MODULE.bazel .bazelrc .bazelversion)
    if [[ -e hum_packages || -L hum_packages ]]; then inputs+=(hum_packages); fi
    if [[ -e hum-packages.lock || -L hum-packages.lock ]]; then inputs+=(hum-packages.lock); fi
    find "${inputs[@]}" \
        -exec stat "${stamp[@]}" {} + -type l -exec stat -L "${stamp[@]}" {} \; | LC_ALL=C sort | cksum
}
last=''
while :; do
    if ! current=$(inputs); then sleep 1; continue; fi
    if [[ $last != "$current" ]]; then
        last=$current
        rm -f -- "$stage/build.cid"
        # Give the build a separate process group and wait interruptibly.
        set -m
        HUM_WATCH_DIR=$stage ./hum check "$package" <&0 &
        build=$!
        set +m
        if wait "$build"; then
            build=''
            if ! after=$(inputs) || [[ $after != "$current" ]]; then last=''; continue; fi
            if [[ -n $server ]]; then
                stop
                # A save during shutdown invalidates the candidate. Restart
                # the installed pair while the next pass checks the new edit.
                if ! after=$(inputs) || [[ $after != "$current" ]]; then last=''; fi
            fi
            if [[ -n $last ]]; then
                mv -f "$stage/rattle-licenses.tar.gz" "$out/"
                mv -f "$stage/app" "$out/$package/${package##*/}"
            fi
            ./hum native "$package" "$port" &
            server=$!
        else
            build=''
            echo 'Native check failed. Waiting for a source change.' >&2
        fi
    fi
    if [[ -n $server && -z $(jobs -pr) ]]; then wait "$server"; exit; fi
    sleep 1
done
