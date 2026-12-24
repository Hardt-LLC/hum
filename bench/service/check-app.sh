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
  *) echo 'Usage: check-app.sh RELEASE [--inferred|--build-inferred BASELINE]' >&2; exit 2 ;;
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

# Keep the package, compiler and runtime fixed within each pair. Never swap
# application sources in a release checkout, even for the baseline control.
baseline=${3:?Provide the baseline checkout for both binding controls}
[[ $(git -C "$baseline" rev-parse HEAD) == "$(<bench/service/baseline)" ]]
private=$(mktemp -d)
trap 'rm -rf -- "$private"' EXIT
bin=.hum/bin/$package
for root in "$baseline" .; do
  revision=$(git -C "$root" rev-parse HEAD)
  # The build runs without DAC override. Mount just the readable workspace.
  stage=$(mktemp -d "$private/workspace.XXXXXXXX")
  chmod 0755 "$stage"
  (umask 022; git -C "$root" archive "$revision" | tar -xf - -C "$stage")
  cmp "$stage/$package/BUILD.bazel" "$package/BUILD.bazel"
  cmp "$stage/$app" "$app"
  (cd "$stage" && ./hum build "$package")
  mv "$stage/$bin/app" "$stage/typed"
  cp "$1/$app" "$stage/$app"
  (cd "$stage" && ./hum build "$package")
  if cmp -s "$stage/typed" "$stage/$bin/app"; then echo 'Binding controls produced identical executables.' >&2; exit 1; fi
  mkdir -p "$root/$bin"
  mv "$stage/typed" "$root/$bin/app"
  mv "$stage/$bin/app" "$root/$bin/app-inferred"
  (cd "$root"; { echo "$revision"; sha256sum "$bin/app" "$bin/app-inferred"; } > "$bin/bindings.sha256")
done
