#!/usr/bin/env bash
set -euo pipefail
# The caller supplies its pinned Docker invocation, including -i and a read-only
# /workspace. The upstream formatter is in-place only; run it on private copies.
package=$1 mode=$2; shift 2
src=$package/src
root=$(pwd -P)
if [[ $(cd -P -- "$src" && pwd -P) != "$root/$src" ]]; then
    echo "Expected a package source directory without symlinks: $src" >&2
    exit 2
fi
[[ $mode = write || $mode = check ]] || exit 2
stage=$(mktemp -d)
pending=''
trap 'rm -rf -- "$stage"; if [[ -n $pending ]]; then rm -f -- "$pending"; fi' EXIT
mkdir "$stage/before" "$stage/after"
# Stop at Bazel package boundaries and never descend linked directories.
# Included assets (such as src/app.css) and .antt proofs are not .rt sources.
find "$src" -type d -exec sh -c '[ -f "$1/BUILD" ] || [ -f "$1/BUILD.bazel" ]' sh {} \; -prune \
    -o -name '*.rt' \( -type f -o -type l \) -print0 > "$stage/files"
if [[ ! -s $stage/files ]]; then echo "No Rattle source files in $src." >&2; exit 2; fi
while IFS= read -r -d '' file; do
    if [[ -L $file ]]; then printf 'Refusing to format linked source: %q\n' "$file" >&2; exit 2; fi
    mkdir -p -- "$stage/before/${file%/*}"
    cp -- "$file" "$stage/before/$file"
done < "$stage/files"

export COPYFILE_DISABLE=1
# No host-writable bind mount, including in write mode. A refusal in any file
# discards the whole candidate. Use the Bazel cache already shared with builds.
tar -C "$stage/before" -cf - . | "$@" bash -euc '
    set -o pipefail
    stage=$(mktemp -d)
    trap "rm -rf -- \"\$stage\"" EXIT
    tar --no-same-owner -C "$stage" -xf -
    chmod -R u+rwX "$stage"
    target=@rattle//tools/format/cli:rattle_format
    formatter=$stage/hum-rattle-format
    if [[ -n ${HUM_LOCAL_RATTLE+x} ]]; then
        # A local checkout may have changed since the last invocation.
        bash host/bazel.sh run --symlink_prefix="$stage/hum-" --script_path="$formatter" "$target" >&2
    else
        # The pinned Docker target is a standalone linux/amd64 executable.
        # Copy first: never execute a mutable cache path or a Bazel wrapper from it.
        digest=d9893bd0487256e963f516eca68a561bf52b8503ff1b3c556f048e11e5161851
        cached=/root/.cache/bazel/hum-format-$(</opt/rattle-revision)
        refuse() { echo "Refusing unverified Rattle formatter. Use a fresh trusted HUM_BAZEL_CACHE." >&2; exit 1; }
        if [[ -e $cached || -L $cached ]]; then
            [[ -f $cached && ! -L $cached ]] || refuse
            install -m 500 -- "$cached" "$formatter"
        else
            # Let Bazel locate the binary, but do not run it before verification.
            bash host/bazel.sh run --symlink_prefix="$stage/hum-" --run_under="/usr/bin/install -m 500" \
                "$target" -- "$formatter" >&2
        fi
        printf "%s  %s\n" "$digest" "$formatter" | sha256sum --check --status || refuse
        if [[ ! -e $cached ]]; then
            pending=$(mktemp "$cached.XXXXXXXX")
            trap "rm -f -- \"\$pending\"; rm -rf -- \"\$stage\"" EXIT
            cp -- "$formatter" "$pending"
            mv -fT -- "$pending" "$cached"
        fi
    fi
    find "$stage" -type f -name "*.rt" -print0 | LC_ALL=C sort -z | xargs -0 "$formatter" >&2
    rm -f -- "$stage"/hum-*
    tar -C "$stage" -cf - .
' | tar --no-same-owner -C "$stage/after" -xf -

# Reject saves made during the (potentially cold) toolchain build.
while IFS= read -r -d '' file; do
    if [[ ! -f $file || -L $file || $(cd -P -- "${file%/*}" && pwd -P) != "$root/${file%/*}" ]] ||
       ! cmp -s -- "$file" "$stage/before/$file"; then
        printf 'Source changed while formatting; rerun ./hum fmt: %q\n' "$file" >&2
        exit 1
    fi
done < "$stage/files"
status=0
while IFS= read -r -d '' file; do
    candidate=$stage/after/$file
    [[ -f $candidate ]] || { printf 'Formatter returned no source for %q\n' "$file" >&2; exit 1; }
    if cmp -s -- "$candidate" "$stage/before/$file"; then continue; fi
    if [[ $mode = check ]]; then
        printf 'Would format %q\n' "$file"
        status=1
    else
        # A sibling rename is atomic and never mutates another hard link.
        pending=$(mktemp "${file%/*}/.hum-fmt.XXXXXXXX")
        cp -p -- "$file" "$pending"
        cat "$candidate" > "$pending"
        mv -f -- "$pending" "$file"
        pending=''
        printf 'Formatted %q\n' "$file"
    fi
done < "$stage/files"
exit "$status"
