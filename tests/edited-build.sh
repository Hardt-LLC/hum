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
run doctor "$mode" --json > ../preflight
grep -Fq '"ok":true' ../preflight
grep -Fq "\"next\":[\"hum\",\"dev\",\"$mode\"]" ../preflight
test ! -e .hum
if [[ $mode = --mac-native ]]; then
    mkdir -p .hum/bin/app
    printf 'existing Linux build\n' > .hum/bin/app/app
    printf '\nmod policy;\n' >> app/src/main.rt
    cat > app/src/policy.rt <<'POLICY'
#![dialect(Rattle)]
#[total]
pub fn may_access() -> bool { false }

#[total]
pub fn check_access() -> bool { may_access() }
POLICY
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
if [[ $mode = --mac-native ]]; then
    # Identical app proof, different whole-program check and executable.
    run test changed --mac --json >"$work/linux" 2>"$work/cross"
    grep -F 'Reused authenticated application theorem' "$work/cross"
    grep -Fq '"mode":"mac"' "$work/linux"
    grep -Fq '"checks":["GET /"]' "$work/linux"
    grep -qx 'existing Linux build' .hum/bin/app/app
    cmp "$app" "$work/good"
fi
if [[ $mode != --vm ]]; then
    # The production inputs are unchanged. A bad test must still stop the build.
    cp app/src/main.rt "$work/main.rt"
    printf '\n#[test]\nfn invalid_test() { missing_counter(); }\n' >> app/src/main.rt
    check_invalid_test() {
        local next=$1 status=0
        shift
        run "$@" --json "$mode" >"$work/out" 2>"$work/err" || status=$?
        test "$status" = 1
        grep -Fq '"stage":"test_theorem"' "$work/out"
        grep -Fq '"code":"name_resolution"' "$work/out"
        grep -Fq "\"next\":[\"hum\",$next,\"--json\",\"$mode\"]" "$work/out"
        grep -Eq '"file":"app/src/main.rt","line":[1-9][0-9]*,"column":[1-9]' "$work/out"
        if grep -Fq -e missing_counter -e "$work" "$work/out" "$work/err"; then exit 1; fi
        cmp "$app" "$work/good"
    }
    check_invalid_test '"check","app"' check
    check_invalid_test '"test","changed"' test changed
    # Type-correct code with a false postcondition must fail inside the
    # verifier, not just during parsing or name resolution.
    cp "$work/main.rt" app/src/main.rt
    printf '\nmod contract;\n' >> app/src/main.rt
    cat > app/src/contract.rt <<'CONTRACT'
#![dialect(Rattle)]
#[total]
pub fn must_not_grant_access() -> bool
    ensures denied { result ≡ false }
{ true }
CONTRACT
    if run check app --json "$mode" >"$work/out" 2>"$work/err"; then exit 1; fi
    grep -Eq '"stage":"(application|test)_theorem"' "$work/out"
    grep -Fq '"code":"proof"' "$work/out"
    cmp "$app" "$work/good"
    rm app/src/contract.rt
    # Valid bodies with no entry point must still fail the final check
    # even when application proof pieces are available from the last build.
    sed 's/^fn main(/fn no_entry(/' "$work/main.rt" > app/src/main.rt
    if run check app --json "$mode" >"$work/out" 2>"$work/err"; then exit 1; fi
    grep -Fq '"stage":"verdict"' "$work/out"
    grep -Fq 'authenticated application proof pieces' "$work/err"
    cmp "$app" "$work/good"
    cp "$work/main.rt" app/src/main.rt
    cat >> app/src/main.rt <<'TEST'

#[test]
fn count_as_json() {
    let mut app = Router::new(7u32);
    routes!(app; "/api/count" => { read: count }, );
    assert_eq!(app.handle("GET", "/api/count", "", "").body(), "7");
}
TEST
    run build "$mode" 2>"$work/test-only" && grep -F 'Reused checked build for identical verdict inputs' "$work/test-only" ||
        { cat "$work/test-only" >&2; exit 1; }
    cmp "$app" "$work/good"
fi
if [[ $mode = --mac-native ]]; then
    # A text edit must reach the binary even when its code modules match.
    cp app/src/main.rt "$work/before-edit.rt"
    sed 's/Workshop counter/Training counter/g' app/src/main.rt > changed
    mv changed app/src/main.rt
    run build "$mode" 2>"$work/module" && grep -F 'Reused ARM64 object' "$work/module" ||
        { cat "$work/module" >&2; exit 1; }
    printf 'GET\t/\t\t\t\n' | env -i "$app" > "$work/replies"
    grep -q 'Training counter' "$work/replies"
    # Remove only the callee's guarantee. The unchanged caller on line 6
    # can no longer prove it terminates, even with warm declaration records.
    cp app/src/policy.rt "$work/policy.rt"
    sed '2s/.*//' "$work/policy.rt" > app/src/policy.rt
    if run check app --json "$mode" >"$work/out" 2>"$work/err"; then exit 1; fi
    grep -Eq '[1-9][0-9]* declaration packs' "$work/err"
    grep -Fq '"code":"proof","line":6,' "$work/out"
    mv "$work/policy.rt" app/src/policy.rt
    # Undo must restore the checked program, not the latest project output.
    cp "$work/before-edit.rt" app/src/main.rt
    run build "$mode" 2>"$work/undo"
    grep -F 'Reused checked build for identical compiler inputs' "$work/undo"
    cmp "$app" "$work/good"
fi
cp app/src/main.rt "$work/saved.rt"
printf '\nfn broken( {\n' >> app/src/main.rt
if run build "$mode" >"$work/out" 2>"$work/err"; then exit 1; fi
test ! -s "$work/out"
grep -Ei 'Rattle compiler: (bodies|test theorem|application theorem)' "$work/err"
cmp "$app" "$work/good"
mv "$work/saved.rt" app/src/main.rt
# A check can reuse the verified candidate, but must not publish over the app.
printf 'unchanged output\n' > "$app"
run check app --json "$mode" >"$work/out"
grep -Fq '"ok":true' "$work/out"
grep -Fq "\"mode\":\"${mode#--}\",\"stage\":\"verdict\",\"findings\":[]" "$work/out"
grep -qx 'unchanged output' "$app"
run test changed --json "$mode" > "$work/out"
grep -Fq '"checks":["GET /"]' "$work/out"
grep -qx 'unchanged output' "$app"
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
run test changed "$mode" --json >"$work/denied" 2>"$work/recheck" && exit 1
grep -Fq '"code":"failed"' "$work/denied"
grep -Fq '"code":"access_denied"' "$work/denied"
grep -Fq '"actor":"member"' "$work/denied"
grep -Fq '"expectedStatus":[200]' "$work/denied"
grep -Fq '"actualStatus":403' "$work/denied"
grep -Fq "\"next\":[\"hum\",\"test\",\"changed\",\"--json\",\"$mode\"]" "$work/denied"
grep -F 'Reused checked build' "$work/recheck"
grep -Fq 'workshop' "$work/denied"
if run preview "$mode" --check >"$work/denied" 2>"$work/recheck"; then exit 1; fi
grep -F 'Reused checked build' "$work/recheck"
grep -q '"ok":false' "$work/denied"
grep -q '/api/workspaces/:team/workshop' "$work/denied"
# The approved policy in this fixture is owner-only. Correct the erroneous
# sample and repeat the same check without changing any grant.
printf '{}\n' > app/preview.json
run test changed --json "$mode" >"$work/corrected"
grep -Fq '"ok":true' "$work/corrected"
grep -Fq '"GET /api/workspaces/:team/workshop":"owner"' "$work/corrected"
if grep -Eq '"(findings|next|actor|expectedStatus|actualStatus)"' "$work/corrected"; then exit 1; fi
test ! -e .hum/bin/app/app
test ! -e .hum/bin/app/app-macos-arm64
printf '%s\n' 'Verified edited counter, authenticated reuse, failed candidate preservation and fresh inbox access checks.'
