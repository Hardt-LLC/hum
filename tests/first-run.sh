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
# Keep this runnable with only Bash and the installed CLI on PATH.
diagnose() {
    local status=$1 code=$2 got=0
    shift 2
    run "$@" >"$work/report" 2>"$work/error" || got=$?
    test "$got" = "$status"
    test ! -s "$work/error"
    test "$(wc -l <"$work/report")" -eq 1
    grep -Fq "\"code\":\"$code\"" "$work/report"
    if grep -Fq -e "$work" -e private-value "$work/report"; then exit 1; fi
}
diagnose 0 ready ./hum doctor --json
grep -Fq '"next":["hum","preview","--offline","--check"]' "$work/report"
diagnose 2 usage hum doctor --vm --json --mac
diagnose 2 usage hum doctor --json --json
diagnose 2 usage hum doctor --json --from private-value
diagnose 2 usage hum check --vm --json --mac
diagnose 2 usage ./hum check --json --offline
diagnose 2 usage hum check --json ../private-value
diagnose 2 preview_required HUM_BUILD_MODE=docker hum check --json --vm
diagnose 1 configured HUM_NATIVE_KEYS=private-value hum doctor --json --offline
diagnose 1 build_conflict HUM_LOCAL_RATTLE=private-value HUM_BUILD_MODE=docker hum doctor --json
printf 'echo private-value > "%s/hook"\n' "$work" >"$work/unsafe-hook"
diagnose 1 tar_missing BASH_ENV="$work/unsafe-hook" hum doctor --native --json
test ! -e "$work/hook"
test ! -e "$work/.local"
run ./hum preview --offline --check > "$work/result.json"
grep -q '"ok":true' "$work/result.json"
grep -q '"workspaceWrites":\["' "$work/result.json"
grep -Fq '"privacyReview":"sampled"' "$work/result.json"
test ! -e .hum
# Check the bundled worker without Git or a project executable. Changing only
# expectations must still run fresh probes; never accept a previous report.
changed() { diagnose "$@" --json; }
changed 0 planned hum test changed --plan
grep -Fq '"ok":false' "$work/report"
if grep -Eq '"(findings|next|privacyReview)"' "$work/report"; then exit 1; fi
grep -Fq '"scope":"inbox"' "$work/report"
changed 0 passed ./hum test changed
grep -Fq '"privacyReview":"sampled"' "$work/report"
grep -Fq '"workspaceWrites":["' "$work/report"
grep -Fq '"mode":"offline"' "$work/report"
grep -Fq '"accessReview":"within_policy"' "$work/report"
# A setting for an unrelated app, malformed input or a built-in override must
# never stand in for approval. The raw approval is not a diagnostic.
changed 2 invalid_access_approval HUM_APPROVED_ACCESS='{"GET /api/workspaces/:team/private-value":"member"}' hum test changed
grep -Fq '"ok":false' "$work/report"
grep -Fq '"stage":"access"' "$work/report"
if grep -Eq '"(next|accessChanges)"' "$work/report"; then exit 1; fi
changed 2 invalid_access_approval HUM_APPROVED_ACCESS='{"GET /api/workspaces/:team/billing":"member"}' hum test changed --offline
changed 2 invalid_access_approval HUM_APPROVED_ACCESS='{' hum test changed --offline
changed 0 passed HUM_APPROVED_ACCESS='{}' hum test changed --offline
grep -Fq '"accessReview":"within_policy"' "$work/report"
printf '%s\n' '{"access":{"GET /api/workspaces/:team/missing":"private-value"}}' > app/preview.json
changed 1 failed hum test changed
grep -Fq '"ok":false' "$work/report"
grep -Fq '"code":"preview_samples"' "$work/report"
grep -Fq '"file":"app/preview.json"' "$work/report"
if grep -Fq '"privacyReview"' "$work/report"; then exit 1; fi
grep -Fq '"next":["hum","test","changed","--json"]' "$work/report"
printf '%s\n' '{"access": "private-value"' > app/preview.json
changed 1 failed hum test changed --offline
grep -Fq '"code":"preview_samples"' "$work/report"
grep -Fq '"next":["hum","test","changed","--json","--offline"]' "$work/report"
printf '{}\n' > app/preview.json
changed 0 passed hum test changed --offline
grep -Fq '"workspaceReads":["' "$work/report"
if grep -Eq '"(findings|next)"' "$work/report"; then exit 1; fi
rm app/preview.json
changed 2 configured HUM_NATIVE_KEYS=private-value hum test changed
if grep -Eq '"(findings|next)"' "$work/report"; then exit 1; fi
changed 2 usage hum test changed --vm --offline
changed 2 usage hum test changed --plan --plan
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
# Even without a kit, use the trusted source audit once. Never suggest
# executing the edited launcher or repeat source text in a fix.
printf '\nfn bad_log() { let password = "private-value"; }\n' >> app/src/main.rt
changed 1 audit_failed hum test changed --vm
grep -Fq '"stage":"audit"' "$work/report"
grep -Fq '"code":"hardcoded-credential","file":"app/src/main.rt","line":' "$work/report"
grep -Fq '"next":["hum","test","changed","--json","--vm"]' "$work/report"
test ! -e "$work/invoked"
cp "$work/original.rt" app/src/main.rt
printf '\n// local change\n' >> app/src/main.rt
changed 2 offline_mismatch hum test changed --offline
status=0
run hum test changed --json > "$work/report" 2> "$work/error" || status=$?
[[ $status == 2 && ! -e "$work/invoked" ]] || exit 1
grep -Eq '"code":"(compiler_missing|vm_runner_missing|unprivileged_user_required)"' "$work/report"
diagnose 1 offline_mismatch hum doctor --offline --json
status=0
run hum doctor --json >"$work/report" 2>"$work/error" || status=$?
test "$status" = 1 && test ! -s "$work/error" && test ! -e "$work/invoked" || exit 1
case $(<"$work/report") in
    *'"code":"compiler_missing"'*)
        grep -Eq '"next":\["hum","toolchain","install","--(vm|mac-native)"\]' "$work/report"
        grep -Fq '"requiresApproval":true' "$work/report" ;;
    *'"code":"vm_runner_missing"'*|*'"code":"unprivileged_user_required"'*)
        grep -Fq '"next":[]' "$work/report" ;;
    *) echo 'Expected an actionable missing compiler or prerequisite.' >&2; exit 1 ;;
esac
# A prebuilt sample cannot establish a verdict, even for an unchanged app.
for source in changed original; do
    if [[ $source = original ]]; then cp "$work/original.rt" app/src/main.rt; fi
    status=0
    run hum check --json >"$work/report" 2>"$work/error" || status=$?
    test "$status" = 2 && test ! -s "$work/error" && test ! -e "$work/invoked" || exit 1
    grep -Eq '"code":"(compiler_missing|vm_runner_missing|unprivileged_user_required)"' "$work/report"
    grep -Fq '"stage":"setup"' "$work/report"
done
printf '\n// local change\n' >> app/src/main.rt
test ! -e "$work/.local"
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
diagnose 1 preview_inputs hum doctor --json
grep -Fq '"next":[]' "$work/report"
changed 2 preview_inputs hum test changed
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
changed 0 passed hum test changed
grep -Fq '"scope":"counter"' "$work/report"
grep -Fq '"checks":["GET /"]' "$work/report"
test ! -e .hum
diagnose 0 ready hum doctor --json
grep -Fq '"next":["hum","dev","--offline"]' "$work/report"
printf 'private-value' > hum-packages.lock
diagnose 1 packages_invalid hum doctor --json --native
rm hum-packages.lock
refuse hum preview --offline --check
printf '#!/bin/sh\nexit 0\n' > hum
refuse hum dev --offline
if run hum dev app 4318 >"$work/output" 2>"$work/error"; then exit 1; fi
grep -q 'hum toolchain install' "$work/error"
printf '%s\n' 'Verified offline startup, compiler guidance and refusal of unsafe inputs or silent build changes.'
