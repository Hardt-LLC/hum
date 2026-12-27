#!/usr/bin/env bash
# The Rattle planner receives only bounded schema declarations. Its previous
# rendering must match the entire installed module before we replace one file.
set -euo pipefail
unset CDPATH
export LC_ALL=C
host=$(cd -P -- "$(dirname "$0")" && pwd)
root=${host%/*}; templates=$host/generate-native
fail() { echo "$1" >&2; exit 1; }
usage() { fail 'Usage: hum generate models NAME SCHEMA.json --native [--admin] [--ci] [--dry-run] | --update [--apply | --check] [--plan-json]'; }
name=$1; shift
schema='' admin=0 native=0 ci=0 dry=0 update=0 apply=0 check=0 json=0
for arg in "$@"; do
    case $arg in
        --native) (( !native )) || usage; native=1 ;;
        --admin) (( !admin )) || usage; admin=1 ;;
        --ci) (( !ci )) || usage; ci=1 ;;
        --dry-run) (( !dry )) || usage; dry=1 ;;
        --update) (( !update )) || usage; update=1 ;;
        --apply) (( !apply )) || usage; apply=1 ;;
        --check) (( !check )) || usage; check=1 ;;
        --plan-json) (( !json )) || usage; json=1 ;;
        -*) usage ;;
        *) [[ -z $schema ]] || usage; schema=$arg ;;
    esac
done
(( native && !(update && (admin || ci || dry)) && !(!update && (apply || check || json)) && !(apply && (check || json)) )) || usage
[[ -f $schema && ! -L $schema ]] || fail 'Expected a regular schema JSON file.'
for file in main.rt.in admin.rt.in desk.rt.in custom_api.rt.in render.awk; do
    [[ -f $templates/$file && ! -L $templates/$file ]] || fail 'Expected regular native templates.'
done
options=(--native --sql); if (( ci )); then options+=(--ci); fi
if (( !update )); then bash "$host/new-native.sh" "${options[@]}" --dry-run "$name" >/dev/null; fi
work=$(mktemp -d "${TMPDIR:-/tmp}/hum-models.XXXXXXXX")
work=$(cd -P -- "$work" && pwd)
locked=false creating=false
cleanup() {
    if $locked; then rm -f -- .hum-model-lock/candidate; rmdir -- .hum-model-lock; fi
    if $creating && [[ ! -L ../$name && . -ef ../$name ]]; then
        shopt -s dotglob nullglob; rm -rf -- ./*; rmdir -- "../$name"
    fi
    rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
head -c 32769 < "$schema" > "$work/input"
: > "$work/history"
if (( update )); then
    for dir in "$name" "$name/app" "$name/app/src"; do [[ -d $dir && ! -L $dir ]] || fail 'Expected a native project with real directories.'; done
    cd -P -- "$name/app/src"
    [[ -f models.rt && ! -L models.rt ]] || fail 'Expected a generated native models.rt file.'
    if (( apply )); then mkdir -m 700 .hum-model-lock || fail 'Model update already in progress.'; locked=true; fi
    head -c 4194305 < models.rt > "$work/current"
    IFS= read -r header < "$work/current"
    case $header in
        "// Hum models v1 $name admin") admin=1 ;;
        "// Hum models v1 $name api") ;;
        *) fail 'Unknown native model version or project name.' ;;
    esac
    sed -n '/^\/\/ schema /p' "$work/current" > "$work/history"
    [[ -s $work/history ]] || fail 'Missing model history.'
fi
# A private CLI install has 0600 sources. Build from an isolated copy, not
# the caller's project or package lock, so the capability-free builder can read it.
compiler=$root/.hum/bin/host/models/models
if [[ ! -x $compiler || $host/models/src/main.rt -nt $compiler || $host/models/src/schema.rt -nt $compiler || $root/lib/hum/src/json.rt -nt $compiler ]]; then
    (
        umask 022
        bash "$host/new-native.sh" --native "$work/tool" >/dev/null
        for file in main schema; do cat "$host/models/src/$file.rt" > "$work/tool/app/src/$file.rt"; done
        # This generated planner has a fresh temporary path every time. Bound
        # its isolated action cache to the lifetime of the trusted build.
        HUM_SANDBOX_CACHE="$work/cache" "$work/tool/hum" build app >&2
        mkdir -p "${compiler%/*}"
        staged=$(mktemp "$compiler.XXXXXXXX")
        trap 'rm -f -- "$staged"' EXIT
        cat "$work/tool/.hum/bin/app/app" > "$staged"
        chmod 755 "$staged"
        mv -f "$staged" "$compiler"
    )
fi
unset HUM_CANDIDATE
{ cat "$work/history"; printf '\0'; cat "$work/input"; } | "$root/hum" worker host/models > "$work/output"
mode=api; if (( admin )); then mode=admin; fi
render() {
    printf '// Hum models v1 %s %s\n' "$name" "$mode"
    awk -v multi=1 -v admin="$admin" -v templates="$templates" -f "$templates/render.awk"
}
sed -n '/^@after$/,/^@plan$/{ /^@/!p; /^@record /p; }' "$work/output" | render > "$work/next"
sed -n '/^@plan$/{ n; p; }' "$work/output" > "$work/plan"
[[ -s $work/plan ]] || fail 'Incomplete model plan.'
if (( update )); then
    sed '/^@after$/,$d' "$work/output" | render > "$work/before"
    cmp -s "$work/before" "$work/current" || fail 'Generated module changed. Preserve local changes before updating.'
    if (( json )); then cat "$work/plan"; fi
    if cmp -s "$work/current" "$work/next"; then
        if (( !json )); then echo 'No model changes.'; fi
        exit 0
    fi
    if (( !json )); then
        echo 'Pending migrations in app/src/models.rt:'
        awk '/^    \("/ { if (FILENAME == ARGV[1]) seen[$0]=1; else if (!($0 in seen)) print }' "$work/current" "$work/next"
    fi
    if (( check )); then exit 2; fi
    if (( apply )); then
        cat "$work/next" > .hum-model-lock/candidate
        if [[ $OSTYPE = darwin* ]]; then mode=$(stat -f '%Lp' models.rt); else mode=$(stat -c '%a' models.rt); fi
        chmod "$mode" .hum-model-lock/candidate
        [[ -f models.rt && ! -L models.rt ]] && cmp -s "$work/current" models.rt || fail 'Generated module changed during update.'
        mv -f .hum-model-lock/candidate models.rt
        echo 'Updated source only. Rebuild, review and run ./hum migrate separately.'
    fi
    exit 0
fi
if (( dry )); then
    echo "Would create $name with app/src/models.rt and app/src/custom_api.rt."
    awk '/^@record / {print "GET/POST /" $2 "; GET/PUT/DELETE /" $2 "/:id"; for(i=3;i<=NF;i++) if(split($i,a,":")==3) print "GET /" $2 "/_join/" a[1]}' "$work/output"
    if (( admin )); then echo 'Role admin required for the dashboard and API.'; fi
    exit 0
fi
mkdir -m 700 -- "./$name"
[[ ! -L ./$name ]] && cd -P -- "./$name" || fail 'Cannot enter new project.'
creating=true
bash "$host/new-native.sh" "${options[@]}" .starter >/dev/null
shopt -s dotglob
mv -- .starter/* .; rmdir .starter
cat "$work/next" > app/src/models.rt
first=$(awk '/^@record / { print $2; exit }' "$work/output")
sed "s/@RESOURCE@/$first/g" "$templates/custom_api.rt.in" > app/src/custom_api.rt
{
    echo '#![dialect(Rust)]'
    echo 'mod models;'
    echo 'mod custom_api;'
    if (( admin )); then echo 'mod desk;'; fi
    echo 'use hum::{Database, Native, Router};'
    echo 'fn main() -> std::io::Result<()> {'
    echo '    let mut app = Router::new(Database::new());'
    if (( admin )); then
        echo '    app.require(hum::Policy::AnyRole(&["admin"]));'
        echo '    app.read("/", |_, req| desk::directory(req, models::COLLECTIONS));'
    else
        echo '    app.read("/", |_, _| hum::Response::text(200, "See /docs for the API reference."));'
    fi
    echo '    let mut ops = Vec::new();'
    echo '    models::register(&mut app, &mut ops);'
    echo '    app.scope(|app| custom_api::register(app, &mut ops));'
    echo "    app.openapi(\"$name API\", \"1.0\", ops);"
    echo '    match Native::from_args()? {'
    if (( admin )); then printf '        Some(native) => native.require_keys()'; else printf '        Some(native) => native'; fi
    echo '.stylesheet(include_str!("app.css")).serve_sql(app, "hum", "hum", models::MIGRATIONS),'
    echo '        None => app.run_sql(models::MIGRATIONS),'
    echo '    }'
    echo '}'
} > app/src/main.rt
if (( admin )); then
    cat "$host/admin.css" > app/app.css
    sed "s/@PROJECT@/$name/g" "$templates/desk.rt.in" > app/src/desk.rt
fi
printf -v mode '%o' "$((0755 & ~$(umask)))"; chmod "$mode" .
creating=false
echo "Created $name. Edit app/src/custom_api.rt. Choose native SQLite or PostgreSQL before ./hum dev."
if (( admin )); then echo 'Set HUM_NATIVE_KEYS with the admin role. Enable native browser login for the dashboard.'; fi
