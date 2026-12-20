#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
image=hum-http-bench:alpha6
case "${1:-}" in
  build)
    [[ $# = 1 ]] || exit 2
    exec docker build --platform linux/amd64 --tag "$image" bench/http ;;
  run)
    shift
    native=${HUM_BENCH_NATIVE:-$PWD/.hum/bin/examples/native/native}
    if [[ ! -f $native || ! -x $native ]]; then
      echo "Build examples/native first or set HUM_BENCH_NATIVE to its executable." >&2; exit 1
    fi
    native=$(cd "$(dirname "$native")" && printf '%s/%s\n' "$PWD" "$(basename "$native")")
    id=$(docker image inspect --format '{{.Id}}' "$image")
    read -r arch version <<< "$(docker version --format '{{.Server.Arch}} {{.Server.Version}}')"
    exec docker run --rm --init --platform linux/amd64 --network none --cpuset-cpus 0,1 --cpus 2 \
      --memory 512m --memory-swap 512m --read-only --cap-drop ALL --security-opt no-new-privileges \
      --user 65534:65534 -e BENCH_IMAGE_ID="$id" -e BENCH_ENGINE_ARCH="$arch" -e BENCH_ENGINE_VERSION="$version" \
      -v "$native:/bench/hum:ro" "$id" "$@" ;;
  clean)
    [[ $# = 1 ]] || exit 2
    exec docker image rm "$image" ;;
  *) echo 'Usage: bench/http/bench.sh {build|run [load options]|clean}' >&2; exit 2 ;;
esac
