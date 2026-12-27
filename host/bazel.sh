#!/usr/bin/env bash
# Run in the compiler environment. Keep startup flags in sync with native/cli/build.go.
set -euo pipefail
operation=$1; shift
startup=(--host_jvm_args=-Xmx900m --host_jvm_args=-XX:ActiveProcessorCount=4)
if [[ -n ${HUM_LOCAL_RATTLE+x} && ${HUM_BAZEL_SERVER:-} = 1 ]]; then
    startup+=(--max_idle_secs=60 --shutdown_on_low_sys_mem)
else
    # Limit JVM thread overhead in one-shot builds without disabling the optimizing compiler.
    startup+=(--batch --host_jvm_args=-XX:CICompilerCount=2 --host_jvm_args=-XX:+UseSerialGC)
fi
if [[ -n ${HUM_LOCAL_RATTLE+x} ]]; then
    set -- "--override_module=rattle=$HUM_LOCAL_RATTLE" "$@"
fi
lock=off
if [[ ${HUM_SANDBOX_OFFLINE:-} = 1 ]]; then lock=error; fi
exec bazel "${startup[@]}" "$operation" --lockfile_mode="$lock" "$@"
