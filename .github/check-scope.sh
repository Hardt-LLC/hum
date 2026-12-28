#!/usr/bin/env bash
# Input: git diff --no-renames --name-status. Classify the entire diff before
# selecting a shortcut. A distribution run includes all guide checks.
set -eu
full() { echo full; exit 0; }
suite=
http=
audit=
native=
while IFS= read -r change || [[ -n $change ]]; do
    [[ $change == $'M\t'* ]] || full
    file=${change#*$'\t'}
    case "$file" in
        README.md|CONTRIBUTING.md|AGENTS.md|site/assets/site.css|site/assets/site.js|site/src/home.rt) ;;
        site/src/book/http.md) http=+http ;;
        host/audit.sh|host/audit.awk|tests/audit.test.mjs|tests/new.test.mjs) audit=+audit ;;
        # Preview-only changes need the Go and offline tests as well as the
        # actual release binary. They do not change project generation.
        native/portable/vm.go|native/portable/emulator.go|native/portable/changes.go|native/portable/doctor.go|\
        tests/first-run.sh|tests/edited-build.sh|tests/standalone.sh|tests/native-tools.sh) native=+native ;;
        tests/site-downloads.test.mjs) ;;
        native/package.sh|native/portable/cli.mod|native/portable/cli.sum|native/portable/install.sh|\
        site/publisher/cli.go|site/publisher/guest.go|site/publisher/starters.go|site/source.files|\
        tests/installed-cli.mjs|tests/generate.test.mjs|tests/native-platform.sh|tests/native-platform-browser.mjs|\
        tests/native-dev.sh|tests/native-failover.sh|tests/native-pg-bridge.sh|tests/roster.test.mjs)
            suite=distribution ;;
        *)
            if [[ $file =~ ^native/toolchain/(internal/proof/|guest/)[a-z0-9_]+\.go$ ]]; then
                native=+native
            elif [[ $file =~ ^native/(portable|cli|check|toolchain)/[a-z0-9_]+\.go$ ]]; then
                suite=distribution
            elif [[ ! $file =~ ^site/src/book/[a-z0-9_-]+\.md$ ]]; then
                full
            fi ;;
    esac
    suite=${suite:-guide}
done
case $suite in
    guide) echo "guide$http$audit$native" ;;
    distribution) echo distribution ;;
    *) full ;;
esac
