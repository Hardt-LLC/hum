#!/usr/bin/env bash
# Exercise the verified distribution, never the host checkout's command.
set -euo pipefail
cli=$1
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd -P "$work"
export HOME=$PWD
mkdir bin
for tool in bash dirname cat mkdir rm rmdir chmod cp tar gzip sed awk ln mktemp mv stat grep uname head find sort id od tr wc basename; do
    ln -s "$(type -P "$tool")" "bin/$tool"
done
ln -s "$cli" bin/hum
(
    export PATH="$PWD/bin"
    hum new my-app
    hum new --triage --ci inbox
    hum new --fieldnotes journal
    hum generate resource tickets title:text active:bool --ci
    for project in my-app inbox journal tickets; do
        cd "$project"
        [[ -f host/native.sh && ! -f host/server.mjs && ! -e package.json && ! -e host/package-lock.json ]]
        hum audit --json | grep -F '"ok":true'
        cd ..
    done
    (
        cd journal
        # This starter always uses a regular build. Docker is absent here.
        status=0
        HUM_BUILD_MODE=docker ./hum check --json >../report 2>../err || status=$?
        test "$status" = 2 && test ! -s ../err || exit 1
        grep -Fq '"mode":"docker","stage":"setup"' ../report
        grep -Fq '"code":"check_incomplete"' ../report
    )
    cd inbox
    test -s AGENTS.md
    hum package install hum_records 0.1.0-alpha.10
    hum package verify
    mkdir -p "$HOME/.local/share/hum/rattle-3237c1496"
    if hum build 2> refused; then exit 1; fi
    grep -F 'toolchain setup is incomplete' refused
    rmdir "$HOME/.local/share/hum/rattle-3237c1496"
    printf 'changed' >> hum_packages/hum_records/src/lib.rt
    if hum build 2> refused; then exit 1; fi
    grep -Ei 'hash|digest|checksum|changed|mismatch' refused
    cd ..
    if hum new --native --hosted collision || [[ -e collision ]]; then exit 1; fi
    if hum new --postgres --triage ambiguous || [[ -e ambiguous ]]; then exit 1; fi
)
for project in my-app inbox journal tickets; do
    test -z "$(find "$project" \( -name '*.mjs' -o -name 'node_modules' -o -name 'package-lock.json' \) -print)"
done
printf '%s\n' 'Native counter, inbox, journal, generated API and locked library passed without Node, npm, Go or Docker.'
