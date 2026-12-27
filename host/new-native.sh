#!/usr/bin/env bash
set -euo pipefail
unset CDPATH
root=$(cd -P -- "$(dirname "$0")/.." && pwd)
usage() { echo 'Usage: hum new [--native] [--server|--api|--sql|--jobs|--triage|--fieldnotes|--relay|--oncall|--roster] [--ci] [--dry-run] <destination>' >&2; exit 2; }
fail() { echo "$1" >&2; exit 1; }
if [[ $# = 1 && $1 = --list ]]; then
    cat <<'LIST'
default      Native counter (no Node.js)
--server     HTML and task API
--api        Versioned records
--sql        Dispatch handoff log
--jobs       Report queue
--fieldnotes Community journal
--relay      WebSocket room
--triage     Team inbox
--oncall     Incident desk
--roster     Organization access register
--native     Native (default)
--hosted     Legacy Node.js host (not available for --roster)
LIST
    exit
fi
native=false ci=false preview=false example=native
while (( $# > 1 )); do
    case $1 in
        --native) [[ $native = false ]] || usage; native=true ;;
        --ci) [[ $ci = false ]] || usage; ci=true ;;
        --dry-run) [[ $preview = false ]] || usage; preview=true ;;
        --server|--api|--sql|--jobs|--triage|--fieldnotes|--relay|--oncall|--roster)
            [[ $example = native ]] || usage
            example=${1#--}; if [[ $example = sql ]]; then example=dispatch; fi ;;
        *) usage ;;
    esac
    shift
done
[[ $native = true && $# = 1 && -n $1 && $1 != -* ]] || usage
dest=$1
while [[ $dest != / && $dest = */ ]]; do dest=${dest%/}; done
# Anchor both creation and rollback in the physical parent, even when the
# caller entered through a symlink that gets retargeted during generation.
parent=.
if [[ $dest = */* ]]; then parent=${dest%/*}; fi
cd -P -- "${parent:-/}" || fail 'Expected a parent directory.'
leaf=${dest##*/}
dest=./$leaf
[[ ! -e $dest && ! -L $dest ]] || fail "Destination already exists: $1"

# Read the same explicit build-input list as the hosted generator. A private
# installation uses mode 0600; create fresh files under the calling user's umask.
copy() {
    local src=$root/$1 target=$dest/${2:-$1}
    [[ -f $src && ! -L $src ]] || fail "Expected a regular file: $src"
    if [[ $preview = false ]]; then
        mkdir -p -- "${target%/*}"
        if [[ $2 = app/BUILD.bazel ]]; then
            sed "s/name = \"$example\"/name = \"app\"/" "$src" > "$target"
        else
            cat "$src" > "$target"
        fi
    fi
}
if [[ $preview = false ]]; then
    mkdir -m 700 -- "$dest"
    [[ ! -L $dest ]] && cd -P -- "$dest" || fail 'Cannot enter the new project.'
    dest=.
    cleanup() {
        if [[ ! -L ../$leaf && . -ef ../$leaf ]]; then
            shopt -s dotglob nullglob
            rm -rf -- ./*
            rmdir -- "../$leaf"
        fi
    }
    trap cleanup EXIT
    trap 'exit 130' INT; trap 'exit 143' TERM
fi
while read -r -a row; do
    for file in "${row[@]:1}"; do copy "${row[0]}/$file" "${row[0]}/$file"; done
done < "$root/host/native.files"
copy host/native.sh host/native.sh
copy "examples/$example/BUILD.bazel" app/BUILD.bazel
copy "examples/$example/src/main.rt" app/src/main.rt
case $example in
    server|dispatch|triage|fieldnotes|relay|oncall|roster)
        copy "examples/$example/app.css" app/app.css
        if [[ $preview = false ]]; then ln -s ../app.css "$dest/app/src/app.css"; fi ;;
esac
if [[ $example = relay ]]; then
    copy examples/relay/app.js app/app.js
    if [[ $preview = false ]]; then ln -s ../app.js "$dest/app/src/app.js"; fi
fi
if [[ $example = triage || $example = roster ]]; then
    copy "examples/$example/src/pages.rt" app/src/pages.rt
fi
if [[ $example = triage ]]; then
    copy examples/triage/src/billing.rt app/src/billing.rt
    copy AGENTS.md AGENTS.md
    copy host/preview.sh host/preview.sh
    while read -r -a row; do
        for file in "${row[@]:1}"; do copy "${row[0]}/$file" "${row[0]}/$file"; done
    done < "$root/host/preview.files"
fi
if [[ $example = api || $example = dispatch || $example = jobs || $example = triage || $example = fieldnotes || $example = oncall || $example = roster ]]; then
    copy host/pg-tunnel.sh host/pg-tunnel.sh
    for file in Dockerfile main.go go.mod go.sum; do copy "deploy/pg-tunnel/$file" "deploy/pg-tunnel/$file"; done
    for file in .dockerignore Dockerfile go.mod go.sum main.go cmd/main.go process_linux.go process_darwin.go protocol.go storage.go sql.go driver.go driver_nocgo.go driver.c driver.h driver_test.go backup.go backup_test.go preview.go preview_test.go; do
        copy "deploy/sqlite/$file" "deploy/sqlite/$file"
    done
fi
if [[ $ci = true ]]; then copy host/native-ci.yml .github/workflows/hum.yml; fi
if [[ $preview = true ]]; then
    echo "Would create a native project at $1 from examples/$example. No files written."
else
    printf -v mode '%o' "$((0755 & ~$(umask)))"
    chmod "$mode" "$dest/hum" "$dest"
    trap - EXIT
    echo "Created native Hum project at $1"
fi
case $example in
    triage) echo 'Read AGENTS.md and run ./hum preview for a private inbox with disposable accounts. Use sample data only.' ;;
    fieldnotes) echo 'Configure native accounts and a private database. See https://hardt-llc.github.io/hum/docs/fieldnotes.html#native' ;;
    roster) echo 'Set HUM_NATIVE_KEYS and choose native SQLite or PostgreSQL. See https://hardt-llc.github.io/hum/docs/roster.html#start' ;;
    api|dispatch|jobs|oncall) echo 'Set HUM_NATIVE_SQLITE to a private directory or configure native PostgreSQL. See https://hardt-llc.github.io/hum/docs/native.html#sqlite' ;;
esac
echo 'Inside that directory, run ./hum doctor, then ./hum dev. Run ./hum audit to review source without a build. Edit app/src/main.rt and run ./hum watch to rebuild on save.'
