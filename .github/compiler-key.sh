#!/usr/bin/env bash
# Read the source launcher's pin without executing it. Only unrelated launcher
# text may vary; a different compiler or build-input fingerprint gets a new key.
set -eu
pin=$(grep '^image=')
[[ $1 =~ ^[a-f0-9]{64}$ && $pin =~ ^image=ghcr\.io/martinshane/rattle-toolchain@sha256:([a-f0-9]{64})$ ]]
echo "fingerprint=${BASH_REMATCH[1]}-$1"
echo "$pin"
