#!/bin/bash
# Release host only. The distributed compiler never instruments an app.
set -euo pipefail
if [[ $# != 5 ]]; then
    echo 'usage: mac.sh PORT COUNTER GRAPH COMPILER_TAR OUTPUT' >&2
    exit 2
fi
kit=$(cd "$(dirname "$0")" && pwd -P)
cd "$1/port-macos"
mkdir -p build
[[ -d seed/mir ]] || ./fetch-seed.sh
work=$(mktemp -d "$PWD/build/profile.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
rustlib=$(rustc --print sysroot)/lib/rustlib/aarch64-apple-darwin
profdata=$rustlib/bin/llvm-profdata
test -x "$profdata"
export MACOSX_DEPLOYMENT_TARGET=14.4 LTO=-flto=thin
export RUSTFLAGS="--remap-path-prefix=$(cd .. && pwd -P)=/rattle --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
rustc --edition 2024 --test ../rattle/compiler/antt-facade/src/pages.rs -o "$work/check-pages"
"$work/check-pages"
(cd rattle-arm64 && cargo build --frozen --release)
# cc-rs forwards profile flags to Apple Clang, whose profile format can
# differ from rustc's. Instrument only Rust, with its matching runtime.
(
    cd antt-link
    cargo test --frozen --release -p antt-bytes --lib hash::tests::
    cargo test --frozen --release -p antt-appendvec --lib sha_ni::tests::
    CFLAGS=-fno-profile-generate RUSTFLAGS="$RUSTFLAGS -Cprofile-generate=$work -Cllvm-args=-vp-counters-per-site=8" \
        cargo build --frozen --release
)
./compiler.sh seed/mir "$work/train" "-Wl,-cache_path_lto,$work/lto" \
    -Wl,-u,___llvm_profile_runtime "$rustlib"/lib/libprofiler_builtins-*.rlib
python3 -B "$kit/mac.py" --train "$1" "$2" "$3" "$4" "$work"
# One final check per edit, unlike the one-off checks of eight libraries.
"$profdata" merge -o "$work/host.profdata" "$work"/profiles/*.profraw \
    --weighted-input="7,$work/profiles/app-verdict.profraw"
(
    cd antt-link
    CFLAGS=-fno-profile-use RUSTFLAGS="$RUSTFLAGS -Cprofile-use=$work/host.profdata" \
        cargo build --frozen --release
)
./compiler.sh seed/mir build/rattle "-Wl,-cache_path_lto,$work/lto"
python3 -B self.py build/rattle "$work/self"
for f in seed/mir/*.bodies; do cmp "$f" "$work/self/$(basename "$f")"; done
echo 'The compiler reproduces its MIR'
# A new executable has a new proof identity. Rebuild in a new directory.
python3 -B "$kit/mac.py" "$@"
