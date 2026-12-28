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
# Do not use the project output as a cache. A hit must republish the authentic
# bytes, even if the workspace has supplied a different executable.
printf 'not the checked app\n' > "$app"
run build "$mode" 2>"$work/rebuild"
grep -F 'Reused checked build' "$work/rebuild"
cmp "$app" "$work/good"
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
# Expectations are not compiler inputs. A hit must still check them against
# the real app: the route is private, even if the new sample claims otherwise.
printf '%s\n' '{"access":{"GET /api/workspaces/:team/workshop":"member"}}' > app/preview.json
if run preview "$mode" --check >"$work/denied" 2>"$work/recheck"; then exit 1; fi
grep -F 'Reused checked build' "$work/recheck"
grep -q '"ok":false' "$work/denied"
grep -q '/api/workspaces/:team/workshop' "$work/denied"
test ! -e .hum/bin/app/app
test ! -e .hum/bin/app/app-macos-arm64
printf '%s\n' 'Verified edited counter, authenticated reuse, failed candidate preservation and fresh inbox access checks.'
