#!/usr/bin/env bash
# Runs on Linux, either in the pinned image or on a trusted local toolchain.
# Standard output is a tar stream; diagnostics must never be mixed into it.
set -euo pipefail
operation=$1; shift
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
targets=() binaries=() options=()
for package in "$@"; do
    targets+=("//$package")
    binaries+=("$package/${package##*/}")
done
if [[ $operation = test ]]; then
    targets+=(//lib/hum:hum_test)
    if [[ -f host/new.mjs ]]; then targets+=(//lib/hum_csv:hum_csv_test //lib/hum_pagination:hum_pagination_test //lib/hum_keyset:hum_keyset_test //lib/hum_selection:hum_selection_test); fi
fi
if [[ -n ${HUM_LOCAL_RATTLE+x} ]]; then
    options+=("--override_module=rattle=$HUM_LOCAL_RATTLE")
fi
if [[ -n ${HUM_BAZEL_ACTION_CACHE:-} ]]; then
    # Share checked actions, but never substitute a previous test run.
    if [[ $HUM_BAZEL_ACTION_CACHE != /* ]]; then
        echo 'HUM_BAZEL_ACTION_CACHE must be an absolute directory for local builds' >&2
        exit 2
    fi
    # Rattle publishes a copy; the verdict we require is an intermediate output.
    options+=("--disk_cache=$HUM_BAZEL_ACTION_CACHE" '--remote_download_regex=.*[.]verdict$' --cache_test_results=no)
fi
# Delay JIT work in the one-shot Bazel JVM, but let hot cache paths reach
# the optimizing compiler. Keep these flags out of long-lived Bazel servers.
bazel --batch --host_jvm_args=-Xmx900m --host_jvm_args=-XX:ActiveProcessorCount=4 \
    --host_jvm_args=-XX:CompileThresholdScaling=10 --host_jvm_args=-XX:+UseSerialGC \
    "$operation" --lockfile_mode=off --symlink_prefix="$tmp/hum-" "${options[@]}" "${targets[@]}" >&2
cd "$tmp/hum-bin"
for binary in "${binaries[@]}"; do test -s "$binary.verdict"; done
if [[ -n ${HUM_LOCAL_RATTLE+x} ]]; then
    # Include the bootstrap notices as well as the source distribution licenses.
    mkdir "$tmp/upstream"
    cp "$HUM_LOCAL_RATTLE/../LICENSE" "$HUM_LOCAL_RATTLE/../NOTICE" "$tmp/upstream/"
    cp -R "$HUM_LOCAL_RATTLE/build/notices" "$tmp/upstream/"
    licenses=$tmp
else
    licenses=/opt/licenses/runtime
fi
tar -czf "$tmp/rattle-licenses.tar.gz" -C "$licenses" upstream
tar -chf - "${binaries[@]}" -C "$tmp" rattle-licenses.tar.gz
