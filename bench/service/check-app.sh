#!/usr/bin/env bash
# Prior releases infer strings. Permit only the opt-in binding change on
# the two body writes; the handler, SQL, decoder and migrations must match.
set -euo pipefail
app=bench/service/app/src/main.rt
if cmp -s "$1/$app" "$app"; then exit 0; fi
sed -e 's/db\.execute("INSERT INTO notes(/db.execute_typed("INSERT INTO notes(/' \
    -e 's/db\.execute("UPDATE notes SET body = /db.execute_typed("UPDATE notes SET body = /' \
    "$1/$app" | cmp - "$app"
