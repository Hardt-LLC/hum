#!/bin/sh
# Published with the exact SHA-256 pins for this build. No second download
# of checksums, no profile edits and no execution of a downloaded program.
set -eu
umask 077
PATH=/usr/bin:/bin
export PATH
unset CDPATH

fail() { printf 'Hum: %s\n' "$1" >&2; exit 1; }

hash() {
    if command -v sha256sum >/dev/null 2>&1; then
        sum=$(sha256sum < "$1") || exit 1
    elif command -v shasum >/dev/null 2>&1; then
        sum=$(shasum -a 256 < "$1") || exit 1
    else
        fail 'A SHA-256 tool (sha256sum or shasum) is required.'
    fi
    printf '%s\n' "${sum%% *}"
}

check_dir() {
    [ -d "$1" ] && [ ! -L "$1" ] || fail 'Expected a real install directory, not a link.'
    case $os in
        darwin) meta=$(stat -f '%u:%Lp' "$1") ;;
        linux) meta=$(stat -c '%u:%a' "$1") ;;
    esac
    mode=${meta#*:}
    [ "${meta%:*}" = "$uid" ] && [ $((0$mode & 022)) = 0 ] ||
        fail 'Unsafe install directory permissions. Use a directory owned by you, not writable by others.'
}

install_hum() {
    version='@VERSION@'
    base='@BASE@'
    case $(uname -s) in
        Darwin) os=darwin ;;
        Linux) os=linux ;;
        *) fail 'Supported systems: macOS and Linux (including WSL2).' ;;
    esac
    case $(uname -m) in
        arm64|aarch64) arch=arm64 ;;
        x86_64|amd64) arch=amd64 ;;
        *) fail 'Supported CPUs: arm64 and x86_64.' ;;
    esac
    case $os-$arch in
        # @PINS@
        *) fail 'No verified Hum download for this platform.' ;;
    esac
    asset=hum-$os-$arch
    case ${HOME:-} in /*) ;; *) fail 'An absolute HOME is required.' ;; esac
    prefix=$HOME/.local
    offline='' upgrade=no verify=no
    while [ "$#" -gt 0 ]; do
        case $1 in
            --verify-only) verify=yes ;;
            --upgrade) upgrade=yes ;;
            --offline) shift; offline=${1:?Expected a directory containing the binary} ;;
            --prefix) shift; prefix=${1:?Expected a prefix under HOME} ;;
            *) fail 'Usage: install.sh [--prefix DIR] [--offline DIR] [--verify-only] [--upgrade]' ;;
        esac
        shift
    done
    case "$prefix/" in
        *'/../'*|*'/./'*|*'//'*) fail 'Unsafe prefix.' ;;
        "$HOME"/) fail 'Choose an install prefix below HOME.' ;;
        "$HOME"/*) ;;
        *) fail 'The prefix must be inside HOME.' ;;
    esac
    if [ -n "$offline" ]; then
        file=$offline/$asset
        [ -f "$file" ] && [ ! -L "$file" ] || fail "Expected a regular file: $asset"
    fi
    if [ "$verify" = yes ]; then
        dir=/tmp
    else
        uid=$(id -u)
        dir=$(cd -P "$HOME" && pwd -P)
        check_dir "$dir"
        rest=${prefix#"$HOME"/}/bin
        while [ -n "$rest" ]; do
            dir=$dir/${rest%%/*}
            case $rest in */*) rest=${rest#*/} ;; *) rest='' ;; esac
            if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then mkdir "$dir"; fi
            check_dir "$dir"
        done
    fi
    tmp=$(mktemp -d "$dir/.hum-XXXXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    if [ -n "$offline" ]; then
        cat < "$file" > "$tmp/hum"
    else
        curl -qfsSL --proto '=https' --proto-redir '=https' --max-filesize 33554432 \
            --connect-timeout 15 --max-time 180 -o "$tmp/hum" "$base$asset"
    fi
    actual=$(hash "$tmp/hum")
    [ "$actual" = "$expected" ] || fail 'Binary checksum mismatch. Nothing was installed.'
    printf 'Verified Hum %s (%s-%s).\n' "$version" "$os" "$arch"
    if [ "$verify" = yes ]; then return; fi

    target=$dir/hum
    receipt=$dir/.hum.sha256
    [ ! -L "$target" ] && [ ! -L "$receipt" ] || fail 'Will not replace an existing link.'
    chmod 700 "$tmp/hum"
    printf '%s\n' "$expected" > "$tmp/receipt"
    if [ -e "$target" ]; then
        [ -f "$target" ] && [ -f "$receipt" ] || fail 'Will not replace an unmanaged command.'
        current=$(hash "$target")
        [ "$current" = "$(cat "$receipt")" ] || fail 'Installed file changed. Will not replace it.'
        if [ "$current" = "$expected" ]; then printf 'Hum already installed.\n'; return; fi
        [ "$upgrade" = yes ] || fail 'Run the installer with --upgrade to replace your existing version.'
        mv -f "$tmp/hum" "$target"
        mv -f "$tmp/receipt" "$receipt"
    else
        [ ! -e "$receipt" ] || fail 'Existing install receipt without a command. Check .hum.sha256.'
        ln "$tmp/hum" "$target"
        ln "$tmp/receipt" "$receipt"
    fi
    printf 'Installed %s\n' "$target"
    if [ "$prefix" = "$HOME/.local" ]; then printf '%s\n' 'For this shell: export PATH="$HOME/.local/bin:$PATH"'; fi
    printf '%s\n' 'Start a private team inbox: hum new --triage inbox'
}

# No install if a piped script is truncated before the function is complete.
install_hum "$@"
