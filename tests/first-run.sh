#!/usr/bin/env bash
# Exercise the distributed binary, not a development build or a project on PATH.
set -euo pipefail
cli=$1
work=$(mktemp -d)
work=$(cd -P -- "$work" && pwd)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/bin"
ln -s "$cli" "$work/bin/hum"
for cmd in bash dirname; do ln -s "$(type -P "$cmd")" "$work/bin/$cmd"; done
cd "$work"
run() { env -i HOME="$work" PATH="$work/bin" "$@"; }
refuse() {
    if run "$@" >"$work/output" 2>"$work/error"; then
        echo 'Unexpected success when the checked starter cannot be used.' >&2; exit 1
    fi
    test ! -s "$work/output"
    grep -qi 'offline' "$work/error"
}
run hum new --triage --ci inbox
run hum new counter
run hum licenses notices
test -s notices/rattle-licenses.tar.gz && test -s notices/elf-license.txt
cd inbox
run ./hum preview --offline --check > "$work/result.json"
grep -q '"ok":true' "$work/result.json"
grep -q '"workspaceWrites":\["' "$work/result.json"
test ! -e .hum
refuse HUM_BUILD_MODE=docker hum preview --check --offline
refuse HUM_NATIVE_KEYS=keys hum dev --offline
refuse HUM_LOCAL_RATTLE= hum dev --offline
refuse hum dev --offline --vm
# An explicit VM build must never invoke a fallback or an edited project script.
vmrefuse() {
    if run "$@" >"$work/output" 2>"$work/error"; then exit 1; fi
    test ! -s "$work/output"
    grep -qi 'VM' "$work/error"
}
vmrefuse HUM_NATIVE_KEYS=keys hum dev --vm
vmrefuse HUM_BUILD_MODE=docker hum preview --check --vm
vmrefuse hum preview --check --vm --vm
vmrefuse hum build --vm --unproved
vmrefuse hum build --vm --fresh --fresh
vmrefuse hum preview --check --fresh
vmrefuse hum doctor --vm --fresh
refuse hum dev --offline --fresh
refuse hum watch --offline
# With no compiler, an edited app must not run the project launcher, start
# Docker or reuse the unedited inbox. A requested regular build still routes.
cp app/src/main.rt "$work/original.rt"
cp hum "$work/launcher"
printf '\n// local change\n' >> app/src/main.rt
printf '#!/bin/sh\necho called > ../invoked\nexit 1\n' > hum
for command in dev watch 'preview --check'; do
    if run hum $command >"$work/output" 2>"$work/error"; then exit 1; fi
    test ! -s "$work/output" && test ! -e "$work/invoked" || exit 1
    grep -Eq 'hum toolchain install --(vm|mac-native)' "$work/error"
done
if run HUM_BUILD_MODE=docker hum dev 2>"$work/error"; then exit 1; fi
test -s "$work/invoked"
mv "$work/launcher" hum
mv "$work/original.rt" app/src/main.rt
vmrefuse hum watch --fresh
vmrefuse hum watch app --vm
vmrefuse HUM_NATIVE_KEYS=keys hum watch --vm
vmrefuse hum dev --vm --mac
refuse hum build --offline --mac
for command in 'watch app --mac' 'build --mac --unproved' 'preview --mac --mac' 'doctor --mac --from /' \
    'build --mac-native --mac' 'preview --mac-native --vm' 'dev --mac-native --offline' \
    'watch --mac-native --unproved' 'build --mac-native --unproved' 'doctor --mac-native --from /'; do
    if run hum $command >"$work/output" 2>"$work/error"; then exit 1; fi
    test ! -s "$work/output"
    grep -qi 'mac' "$work/error"
done
for mode in --mac --mac-native; do
    if run HUM_NATIVE_KEYS=keys hum dev "$mode" >"$work/output" 2>"$work/error"; then exit 1; fi
    grep -qi 'unconfigured' "$work/error"
    if run ./hum watch "$mode" >"$work/output" 2>"$work/error"; then exit 1; fi
    test ! -s "$work/output"
    grep -q 'cannot use Mac compiler' "$work/error"
    if run ./hum preview "$mode" --check >"$work/output" 2>"$work/error"; then exit 1; fi
    test ! -s "$work/output"
    grep -q 'cannot use Mac compiler' "$work/error"
done
# A missing kit must be the reason this valid starter fails. A stale library
# pin or accidental dependence on the project launcher is not equivalent.
if run hum preview --vm --check >"$work/output" 2>"$work/error"; then exit 1; fi
test ! -s "$work/output"
grep -q 'cannot use VM compiler' "$work/error"
test ! -e .hum
mkdir hum_packages
refuse hum preview --offline --check
vmrefuse hum preview --vm --check
rmdir hum_packages
printf 'extra' > app/src/other.rt
refuse hum preview --offline --check
rm app/src/other.rt
mv app/src/pages.rt app/src/other.rt
ln -s other.rt app/src/pages.rt
refuse hum preview --offline --check
vmrefuse hum preview --vm --check
rm app/src/pages.rt
mv app/src/other.rt app/src/pages.rt
printf '\n// edit\n' >> lib/hum/src/lib.rt
refuse hum preview --offline --check
vmrefuse hum preview --vm --check
# A library change cannot silently switch a private preview to the project
# launcher. An explicitly chosen regular build must still start with audit.
if run hum preview --check > "$work/output" 2> "$work/error"; then exit 1; fi
test ! -s "$work/output"
grep -q 'No other builder was started' "$work/error"
if run HUM_BUILD_MODE=docker hum preview --check > "$work/output" 2> "$work/error"; then exit 1; fi
grep -q 'preview stopped at audit' "$work/error"
cd ../counter
refuse hum preview --offline --check
printf '#!/bin/sh\nexit 0\n' > hum
refuse hum dev --offline
if run hum dev app 4318 >"$work/output" 2>"$work/error"; then exit 1; fi
grep -q 'hum toolchain install' "$work/error"
printf '%s\n' 'Verified offline startup, compiler guidance and refusal of unsafe inputs or silent build changes.'
