#!/usr/bin/env bash
# Input: git diff --no-renames --name-status. Only edits to known paths can
# use the site build. Keep every extra check required by a mixed change.
set -eu
suite=full
http=
audit=
while IFS= read -r change || [[ -n $change ]]; do
    case "$change" in
        $'M\t'README.md|$'M\t'AGENTS.md|$'M\t'site/assets/site.css|$'M\t'site/assets/site.js|$'M\t'site/src/home.rt) ;;
        $'M\t'site/src/book/http.md) http=+http ;;
        $'M\t'host/audit.sh|$'M\t'host/audit.awk|$'M\t'tests/audit.test.mjs|$'M\t'tests/new.test.mjs) audit=+audit ;;
        *)
            if [[ ! $change =~ ^M$'\t'site/src/book/[a-z0-9_-]+\.md$ ]]; then
                echo full
                exit 0
            fi ;;
    esac
    suite=guide
done
echo "$suite$http$audit"
