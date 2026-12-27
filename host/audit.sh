#!/usr/bin/env bash
# Shared by hosted and native projects. No app launcher, compiler or database.
set -euo pipefail
export LC_ALL=C
unset CDPATH GLOBIGNORE
shopt -s dotglob nullglob

usage='Usage: ./hum audit [package] [--json]'
json=0
fail() {
    if (( json )); then printf '{"ok":false,"error":"%s"}\n' "$1"
    else printf 'Audit stopped: %s\n' "$1" >&2; fi
    exit 2
}
if [[ $# = 1 && ( $1 = --help || $1 = -h ) ]]; then
    echo "$usage"
    echo 'Check Rattle sources offline. Exit 0: no findings, 1: review findings, 2: incomplete check.'
    exit 0
fi
if [[ ${!#} = --json ]]; then json=1; fi
pkg=app
if [[ -f host/new.mjs ]]; then pkg=examples/triage; fi
if (( $# > json )); then pkg=$1; fi
[[ $# -le $((json + 1)) && $pkg =~ ^[a-zA-Z_][a-zA-Z0-9_]*(/[a-zA-Z_][a-zA-Z0-9_]*)*$ ]] || fail "$usage"

# Keep paths safe for both JSON and terminal diagnostics. Embedded CSS/JS
# links are assets, not modules. Never descend a link or a nested package.
src=$pkg/src
if [[ $(cd -P -- "$src" 2>/dev/null && pwd -P) != "$(pwd -P)/$src" ]]; then
    fail 'Choose an existing package with a non-linked src directory.'
fi
files=()
collect() {
    local dir=$1 path
    [[ -r $dir && -x $dir ]] || fail 'Cannot read a source directory.'
    if [[ -f $dir/BUILD || -f $dir/BUILD.bazel ]]; then return; fi
    for path in "$dir"/*; do
        if [[ -L $path ]]; then
            case $path in *.css|*.js) continue ;; esac
            fail 'Replace linked source files or directories with local files.'
        elif [[ -d $path ]]; then
            collect "$path"
        elif [[ $path = *.rt ]]; then
            [[ $path =~ ^[a-zA-Z0-9_./\ -]+$ ]] || fail 'Use plain letters, digits, spaces, dots, dashes or underscores in source paths.'
            [[ -f $path && -r $path ]] || fail 'Expected readable, regular Rattle source files.'
            files+=("$path")
        fi
    done
}
collect "$src"
(( ${#files[@]} )) || fail 'No Rattle source files found in this package.'
triage=0
if [[ $pkg = examples/triage || ( $pkg = app && ( -f host/preview.sh || -f host/triage-preview.mjs ) ) ]]; then
    [[ -f $src/main.rt ]] || fail 'Restore the Triage entry point in src/main.rt.'
    triage=1
fi
exec awk -v pkg="$pkg" -v json="$json" -v triage="$triage" -f host/audit.awk "${files[@]}"
