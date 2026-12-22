#!/usr/bin/env bash
# Create a typed resource in the calling directory, even from a private CLI install.
set -euo pipefail
unset CDPATH
export LC_ALL=C
host=$(cd -P -- "$(dirname "$0")" && pwd)
fail() { printf '%s\n' "$1" >&2; exit 1; }
usage() { printf '%s\n' 'Usage: hum generate resource <name> <field>:<text|integer|bool>... --native [--ci] [--dry-run]' \
    '       hum generate models <name> <schema.json> --native [--admin] [--ci] [--dry-run]' \
    '       hum generate models <name> <schema.json> --native --update [--check] [--plan-json] | --apply'; }
case ${1:-} in
    -h|--help) usage; exit 0 ;;
    models|resource) command=$1; shift ;;
    *) usage >&2; exit 2 ;;
esac
if [[ ${1:-} = --help ]]; then usage; exit 0; fi
identifier() {
    local value=$1 kind=$2
    [[ ${#value} -le 40 && $value =~ ^[a-z][a-z0-9]*(_[a-z0-9]+)*$ ]] ||
        fail "$kind name must start with a lowercase letter and use up to 40 lowercase letters, digits and single separating underscores."
    case $value in
        id|revision|as|break|const|continue|crate|else|enum|extern|false|fn|for|if|impl|in|let|loop|match|mod|move|mut|pub|ref|return|self|static|struct|super|trait|true|type|unsafe|use|where|while|async|await|dyn|abstract|become|box|do|final|macro|override|priv|typeof|unsized|virtual|yield|try|gen|union|select|from|join|group|order|by|insert|update|delete|create|drop|alter|table|with|returning|null|and|or|not|limit|offset|default|primary|references|check|unique|constraint|conflict|into|rollback|constructor|prototype|sqlite_*|pg_*|hum_*) fail "$kind name '$value' is reserved." ;;
    esac
    if [[ $kind = Resource ]]; then
        case $value in healthz|readyz|docs|con|prn|aux|nul|com[1-9]|lpt[1-9]) fail "Resource name '$value' is reserved." ;; esac
    fi
}
name=${1:-}; identifier "$name" Resource; shift
if [[ $command = models ]]; then exec bash "$host/models.sh" "$name" "$@"; fi
native=false ci=false preview=false fields='' seen=' ' count=0
for arg in "$@"; do
    case $arg in
        --native) [[ $native = false ]] || fail 'Duplicate --native option.'; native=true ;;
        --dry-run) [[ $preview = false ]] || fail 'Duplicate --dry-run option.'; preview=true ;;
        --ci) [[ $ci = false ]] || fail 'Duplicate --ci option.'; ci=true ;;
        -*) fail 'Unknown option. Use --native, --dry-run or --ci.' ;;
        *) field=${arg%%:*}; type=${arg#*:}
           [[ $arg = *:* ]] || fail 'Expected field:type.'
           identifier "$field" Field
           case $type in text|integer|bool) ;; *) fail 'Expected field type text, integer or bool.' ;; esac
           [[ $seen != *" $field "* ]] || fail "Duplicate field '$field'."
           (( count < 12 )) || fail 'Supply 1 to 12 fields.'
           count=$((count + 1)); seen+="$field "; fields+="${fields:+ }$arg" ;;
    esac
done
[[ $native = true ]] || fail 'Pass --native for native resource generation.'
(( count > 0 )) || fail 'Supply 1 to 12 fields.'
[[ ! -e ./$name && ! -L ./$name ]] || fail "Destination already exists: $name"
options=(--native --sql); if [[ $ci = true ]]; then options+=(--ci); fi
templates=$host/generate-native
for input in render.awk main.rt.in custom_api.rt.in schema.sql.in; do
    [[ -f $templates/$input && ! -L $templates/$input ]] || fail "Expected a regular generator template: $input"
done
if [[ $preview = true ]]; then
    bash "$host/new-native.sh" "${options[@]}" --dry-run "$name" >/dev/null
    printf 'Would create %s with GET/POST /%s, GET/PUT/DELETE /%s/:id, app/src/schema.sql and app/src/custom_api.rt.\n' "$name" "$name" "$name"
    if [[ $ci = true ]]; then printf '%s\n' '.github/workflows/hum.yml'; fi
    exit 0
fi
# Keep the entire assembly private. All subsequent writes (including rollback)
# are relative to the directory we entered, not a re-resolved caller path.
mkdir -m 700 -- "./$name"
[[ ! -L ./$name ]] && cd -P -- "./$name" || fail 'Cannot enter the new project.'
cleanup() {
    if [[ ! -L ../$name && . -ef ../$name ]]; then
        shopt -s dotglob nullglob
        rm -rf -- ./*
        rmdir -- "../$name"
    fi
}
trap cleanup EXIT
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
bash "$host/new-native.sh" "${options[@]}" .starter >/dev/null
shopt -s dotglob
mv -- .starter/* .
rmdir -- .starter
for file in main.rt custom_api.rt schema.sql; do
    awk -v resource="$name" -v declarations="$fields" -f "$templates/render.awk" "$templates/$file.in" >"app/src/$file"
done
printf -v mode '%o' "$((0755 & ~$(umask)))"
chmod "$mode" .
trap - EXIT
printf 'Created native resource %s. Edit app/src/custom_api.rt for custom routes.\n' "$name"
printf 'In %s, set HUM_NATIVE_SQLITE to an absolute private directory (or configure native PostgreSQL), then run ./hum dev.\n' "$name"
