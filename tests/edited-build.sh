#!/usr/bin/env bash
# Optional integration check. Requires an installed, matching compiler kit.
set -euo pipefail
cli=${1:?Pass the absolute path to the release CLI}
mode=${2:---vm}
case $mode in --mac|--vm) ;; *) exit 2 ;; esac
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
run build "$mode"
test -x .hum/bin/app/app
test -s .hum/bin/rattle-licenses.tar.gz
run licenses "$work/notices"
cmp "$work/notices/rattle-licenses.tar.gz" .hum/bin/rattle-licenses.tar.gz
cp .hum/bin/app/app "$work/good"
printf '\nfn broken( {\n' >> app/src/main.rt
if run build "$mode" >"$work/out" 2>"$work/err"; then exit 1; fi
test ! -s "$work/out"
grep -Ei 'Rattle compiler: (bodies|test theorem|application theorem)' "$work/err"
cmp .hum/bin/app/app "$work/good"
cd ../inbox
# The extra route has to appear in the running router. A cached starter cannot pass.
sed '/app.try_read("\/api\/workspaces\/:team\/issues", queue);/a\
    app.try_read("/api/workspaces/:team/workshop", queue);' app/src/main.rt > changed
mv changed app/src/main.rt
run preview "$mode" --check > "$work/report"
grep -q '"ok":true' "$work/report"
grep -q '/api/workspaces/:team/workshop' "$work/report"
test ! -e .hum/bin/app/app
printf '%s\n' 'Verified edited counter, failed candidate preservation and a new checked inbox route.'
