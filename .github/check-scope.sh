#!/usr/bin/env bash
# Input: git diff --no-renames --name-status. Quoted paths, additions,
# deletions, type changes and the executable HTTP tutorial need every lane.
set -eu
suite=full
while IFS= read -r change; do
    if [[ ! $change =~ ^M$'\t'site/src/book/[a-z0-9_-]+\.md$ || $change == */http.md ]]; then
        echo full
        exit 0
    fi
    suite=guide
done
echo "$suite"
