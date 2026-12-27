#!/usr/bin/env bash
# Run after building site, counter, desk and dispatch. The publisher itself
# uses only the standard library. Full distributions build two checked starters.
set -euo pipefail
unset CDPATH
cd -P -- "$(dirname "$0")/.."
exec env GOWORK=off GO111MODULE=off GOTOOLCHAIN=local go run ./site/publisher "$@"
