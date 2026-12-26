#!/usr/bin/env bash
set -euo pipefail

expect() {
    local expected=$1 actual
    shift
    actual=$(printf '%s\n' "$@" | bash .github/check-scope.sh)
    if [[ $actual != "$expected" ]]; then
        printf 'Expected %s, got %s for:\n' "$expected" "$actual" >&2
        printf '  %q\n' "$@" >&2
        exit 1
    fi
}

guide=$'M\tsite/src/book/triage.md'
http=$'M\tsite/src/book/http.md'
audit=$'M\thost/audit.awk'
expect guide "$guide" $'M\tAGENTS.md' $'M\tREADME.md' $'M\tsite/assets/site.css' $'M\tsite/assets/site.js' $'M\tsite/src/home.rt'
expect guide+http "$http" "$guide"
expect guide+audit "$guide" "$audit" $'M\thost/audit.sh' $'M\ttests/audit.test.mjs' $'M\ttests/new.test.mjs'
expect guide+http+audit "$http" "$audit" "$guide"
expect guide+http+audit "$audit" "$guide" "$http"

# Never drop an unrecognized change, even after selecting a narrower check.
expect full
expect full "$guide" '' "$http"
for change in $'M\thum' $'M\tlib/hum/src/http.rt' $'M\t.github/workflows/pages.yml' \
    $'M\thost/new.mjs' $'M\thost/triage-preview.mjs' $'M\tsite/src/main.rt' $'M\tsite/src/book/sub/page.md' \
    $'A\tsite/src/book/new.md' $'D\tREADME.md' $'T\thost/audit.sh' $'R100\tREADME.md\tAGENTS.md' \
    $'M\t"site/src/book/http.md"' $'M\thost/audit.awk\textra' 'M README.md'; do
    expect full "$change" "$guide"
    expect full "$http" "$audit" "$change"
done
echo 'Check scope guards passed.'
