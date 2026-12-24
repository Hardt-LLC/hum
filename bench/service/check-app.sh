#!/usr/bin/env bash
# The baseline and candidate use exactly the same application. The inferred
# reference may differ only in the two method names on the body writes.
set -euo pipefail
package=bench/service/app
app=$package/src/main.rt
cmp "$1/$package/BUILD.bazel" "$package/BUILD.bazel"
case ${2:-} in
  '') cmp "$1/$app" "$app"; exit ;;
  --inferred|--build-inferred) ;;
  *) echo 'Usage: check-app.sh RELEASE [--inferred|--build-inferred]' >&2; exit 2 ;;
esac
ref=$(<bench/service/reference)
[[ $(git -C "$1" rev-parse HEAD) == "$ref" ]]
git -C "$1" show "$ref:$app" | cmp - "$1/$app"
for prefix in 'db.execute("INSERT INTO notes(' 'db.execute("UPDATE notes SET body = '; do
  [[ $(grep -Fc "$prefix" "$1/$app") == 1 ]]
done
sed -e 's/db\.execute("INSERT INTO notes(/db.execute_typed("INSERT INTO notes(/' \
    -e 's/db\.execute("UPDATE notes SET body = /db.execute_typed("UPDATE notes SET body = /' \
    "$1/$app" | cmp - "$app"
if [[ $2 == --inferred ]]; then exit 0; fi

# Use the same committed runtime, Bazel package/target, build flags and
# compiler for both. Replace the typed source only in a disposable copy.
candidate=$(git rev-parse HEAD)
private=$(mktemp -d)
trap 'rm -rf -- "$private"' EXIT
# The build runs without DAC override. Bind only the readable workspace;
# keep the parent private even on shared runners.
stage=$private/workspace
mkdir -m 0755 "$stage"
(umask 022; git archive "$candidate" | tar -xf - -C "$stage")
cmp "$stage/$app" "$app"
bin=.hum/bin/$package
(cd "$stage" && ./hum build "$package")
mv "$stage/$bin/app" "$stage/typed"
cp "$1/$app" "$stage/$app"
(cd "$stage" && ./hum build "$package")
if cmp -s "$stage/typed" "$stage/$bin/app"; then echo 'Binding controls produced identical executables.' >&2; exit 1; fi
mkdir -p "$bin"
mv "$stage/typed" "$bin/app"
mv "$stage/$bin/app" "$bin/app-inferred"
{ echo "$candidate"; sha256sum "$bin/app" "$bin/app-inferred"; } > "$bin/bindings.sha256"
