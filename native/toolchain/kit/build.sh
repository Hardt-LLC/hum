#!/bin/bash
# Release-engineering only. Bazel resolves the embedded starter's dependencies
# online as in a site build. Never point this at an application or untrusted cache.
set -euo pipefail
unset CDPATH
export LC_ALL=C
umask 077
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# = 1 && $1 = /*.tar ]] || fail 'Usage: /bin/bash native/toolchain/kit/build.sh /absolute/path/to/new-kit.tar'
out=$1
[[ ! -e $out && ! -L $out ]] || fail 'The output path must not exist.'
root=$(cd -P -- "$(dirname "$0")/../../.." && pwd)
image=$(sed -n 's/^image=//p' "$root/hum")
[[ $image =~ ^ghcr\.io/martinshane/rattle-toolchain@sha256:[0-9a-f]{64}$ ]] || fail 'Expected exactly one pinned Hum toolchain image.'
cache=${HUM_BAZEL_CACHE:-hum-bazel-3237c14}
if [[ $cache = /* ]]; then
    [[ -d $cache/_bazel_root && $cache != *:* ]] || fail 'Expected an absolute trusted Bazel cache directory.'
else
    [[ $cache =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || fail 'Expected a trusted Docker volume name or an absolute Bazel cache directory.'
fi
work=$(mktemp -d /tmp/hum-compiler-kit.XXXXXXXX)
staged=''
cleanup() { rm -rf -- "$work"; if [[ -n $staged ]]; then rm -f -- "$staged"; fi; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
staged=$(mktemp "${out%/*}/.hum-compiler-kit.XXXXXXXX")
(cd -- "$root" && umask 022 && ./hum new --native --triage "$work/project") >&2
cp "$root/native/toolchain/kit/pack.py" "$work/pack.py"
chmod 0444 "$work/pack.py"
# A single container sees the same seed at /workspace for all Bazel commands
# and all symlink resolution. Only the cache is writable on the host; the kit
# itself streams out on stdout. Do not mount the checkout, home or Docker socket.
docker run --rm --platform linux/amd64 --cap-drop ALL --security-opt no-new-privileges \
    -v "$work/project:/workspace:ro" -v "$work/pack.py:/kit-pack.py:ro" \
    -v "$cache:/root/.cache/bazel" -w /workspace "$image" bash -euo pipefail -c '
        bash host/bazel.sh build --symlink_prefix=/tmp/hum- //app:app >&2
        verdict=/tmp/hum-bin/app/app.verdict
        test -s "$verdict" && cmp -- "$verdict" /tmp/hum-bin/app/app || exit 1
        [[ $(od -An -tx1 -N4 "$verdict" | tr -d " \n") = 7f454c46 ]] || exit 1
        bash host/bazel.sh aquery --symlink_prefix=/tmp/hum- --output=jsonproto \
            "//app:app + //app:app.tests" >/tmp/hum-actions.json
        execroot=$(bash host/bazel.sh info execution_root)
        [[ $execroot = /root/.cache/bazel/*/execroot/_main && -d $execroot ]] || exit 1
        exec python3 -B /kit-pack.py /tmp/hum-actions.json "$execroot"
    ' >"$staged"
# Atomic, no overwrite (including dangling symlinks); stage on the same FS.
link "$staged" "$out"
printf '%s\n' 'Created compiler kit.' >&2
