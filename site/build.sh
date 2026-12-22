#!/usr/bin/env bash
# Run after building site, counter, desk and dispatch. No modules or downloads
# are needed to compile the publisher; the two browser dependencies are pinned.
set -euo pipefail
unset CDPATH
cd -P -- "$(dirname "$0")/.."
exec env GOWORK=off GO111MODULE=off GOTOOLCHAIN=local go run ./site/publisher "$@"
