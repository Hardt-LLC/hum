#!/usr/bin/env bash
# Optional integration check. Requires an installed, matching compiler kit.
set -euo pipefail
cli=${1:?Pass the absolute path to the release CLI}
mode=${2:---vm}
case $mode in
    --mac|--vm) app=.hum/bin/app/app ;;
    --mac-native) app=.hum/bin/app/app-macos-arm64 ;;
    *) exit 2 ;;
esac
work=$(mktemp -d)
work=$(cd -P -- "$work" && pwd)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
run() { env -i HOME="$HOME" PATH=/usr/bin:/bin "$cli" "$@"; }
run new counter
run new --triage inbox
cd counter
sed 's/Native counter/Workshop counter/g' app/src/main.rt > changed
mv changed app/src/main.rt
if [[ $mode = --mac-native ]]; then
    mkdir -p .hum/bin/app
    printf 'existing Linux build\n' > .hum/bin/app/app
fi
run build "$mode"
test -x "$app"
if [[ $mode = --mac-native ]]; then
    grep -qx 'existing Linux build' .hum/bin/app/app
    /usr/bin/file "$app" | grep -F 'Mach-O 64-bit executable arm64'
    /usr/bin/codesign --verify --strict "$app"
    # Execute the published binary, not a bundled starter or a CLI interpreter.
    printf 'GET\t/\t\t\t\nPOST\t/api/count\t\t\t\n' | env -i "$app" > "$work/replies"
    grep -q 'Workshop counter' "$work/replies"
    grep -q '"body":"1"' "$work/replies"
fi
test -s .hum/bin/rattle-licenses.tar.gz
run licenses "$work/notices"
cmp "$work/notices/rattle-licenses.tar.gz" .hum/bin/rattle-licenses.tar.gz
cp "$app" "$work/good"
printf '\nfn broken( {\n' >> app/src/main.rt
if run build "$mode" >"$work/out" 2>"$work/err"; then exit 1; fi
test ! -s "$work/out"
grep -Ei 'Rattle compiler: (bodies|test theorem|application theorem)' "$work/err"
cmp "$app" "$work/good"
cd ../inbox
# The extra route has to appear in the running router. A cached starter cannot pass.
sed '/app.try_read("\/api\/workspaces\/:team\/issues", queue);/a\
    app.try_read("/api/workspaces/:team/workshop", queue);' app/src/main.rt > changed
mv changed app/src/main.rt
run preview "$mode" --check > "$work/report"
grep -q '"ok":true' "$work/report"
grep -q '/api/workspaces/:team/workshop' "$work/report"
test ! -e .hum/bin/app/app
test ! -e .hum/bin/app/app-macos-arm64
printf '%s\n' 'Verified edited counter, failed candidate preservation and a new checked inbox route.'
