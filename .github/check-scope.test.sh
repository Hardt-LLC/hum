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
native=$'M\tnative/portable/vm.go'
cli=$'M\tnative/portable/main.go'
expect guide "$guide" $'M\tAGENTS.md' $'M\tREADME.md' $'M\tsite/assets/site.css' $'M\tsite/assets/site.js' $'M\tsite/src/home.rt'
expect guide+http "$http" "$guide"
expect guide+audit "$guide" "$audit" $'M\thost/audit.sh' $'M\ttests/audit.test.mjs' $'M\ttests/new.test.mjs'
expect guide+http+audit "$http" "$audit" "$guide"
expect guide+http+audit "$audit" "$guide" "$http"
expect guide+native "$native" $'M\tnative/toolchain/internal/proof/diagnostic.go' $'M\ttests/first-run.sh'
expect guide+http+audit+native "$native" "$audit" "$http" "$guide" $'M\tCONTRIBUTING.md'
expect guide+http+audit+native "$http" "$native" "$audit" "$native"
expect distribution "$cli" "$guide" "$audit" "$http" "$native"
expect distribution "$native" "$cli"
for change in $'M\tnative/cli/dev.go' $'M\tnative/toolchain/mac.go' $'M\tnative/check/check.go' \
    $'M\tnative/package.sh' $'M\tsite/publisher/cli.go' $'M\tsite/source.files' $'M\ttests/installed-cli.mjs'; do
    expect distribution "$change"
done

# Never drop an unrecognized change, even after selecting a narrower check.
expect full
expect full "$guide" '' "$http"
for change in $'M\thum' $'M\tlib/hum/src/http.rt' $'M\t.github/workflows/pages.yml' \
    $'M\thost/new.mjs' $'M\thost/triage-preview.mjs' $'M\tsite/src/main.rt' $'M\tsite/src/book/sub/page.md' \
    $'A\tsite/src/book/new.md' $'D\tREADME.md' $'T\thost/audit.sh' $'R100\tREADME.md\tAGENTS.md' \
    $'M\t"site/src/book/http.md"' $'M\thost/audit.awk\textra' 'M README.md' \
    $'M\tnative/preview/run.go' $'M\tnative/edge/main.go' $'M\tnative/toolchain/kit/build.sh' \
    $'M\tnative/toolchain/test/other.go' $'M\tnative/cli/../test.go' $'M\tnative/check/main.go\textra.go' \
    $'M\tsite/publisher/archives.go' $'D\tnative/portable/doctor.go' $'A\tnative/cli/future.go'; do
    expect full "$change" "$guide"
    expect full "$http" "$audit" "$change"
    expect full "$native" "$change"
    expect full "$cli" "$change" "$native"
done

# No cache hit across different compilers or checked inputs, even if the
# launcher otherwise stays the same. A missing or ambiguous pin must fail.
printf -v first '%064d' 1
printf -v second '%064d' 2
compiler="image=ghcr.io/martinshane/rattle-toolchain@sha256:"
key() { bash .github/compiler-key.sh "$1" | sed -n 's/^fingerprint=//p'; }
original=$(key "$first" <<< "$compiler$first")
[[ -n $original && $original == "$(printf '%s\n' 'echo changed' "$compiler$first" | key "$first")" ]]
[[ $original != "$(key "$first" <<< "$compiler$second")" ]]
[[ $original != "$(key "$second" <<< "$compiler$first")" ]]
for invalid in '' 'image=latest' "${compiler}short" "$compiler$first"$'\n'"$compiler$second"; do
    if bash .github/compiler-key.sh "$first" <<< "$invalid"; then echo 'Accepted invalid compiler pin.' >&2; exit 1; fi
done
if bash .github/compiler-key.sh '' < hum; then echo 'Accepted empty build input hash.' >&2; exit 1; fi
echo 'Check scope and compiler cache guards passed.'
