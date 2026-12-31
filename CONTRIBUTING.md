# Working on Hum

Run these commands in the **framework checkout**, not in a generated app. Use the [build prerequisites](https://hardt-llc.github.io/hum/docs/index.html#prerequisites) and Go 1.25+ for the publisher, CLI and installer tests. Only build trusted code; keep secrets outside the workspace.

Run `./hum test native` for the offline CLI, preview, package and sandbox checks. This requires Go 1.25+, a C compiler and SQLite development headers, not Node or Docker. `./hum doctor` checks your build environment. `./hum test` also compiles and tests the native counter, inbox and journal.

Only the hosted compatibility and browser checks below need Node. For those checks run `npm ci --ignore-scripts`. Use Chrome or run `npx playwright install chromium` and omit `HUM_BROWSER=chrome`.

## Work on the guide

Edit [the chapters](site/src/book/) and their [navigation](site/src/book.rt). Keep section IDs stable. The [renderer](site/src/prose.rt) supports a subset of Markdown. The compiler embeds the chapters and the actual counter and server listings.

- Run `./hum watch site` and open `http://127.0.0.1:4321/` for live editing.
- Run `HUM_BROWSER=chrome ./hum test site` to build the site and demos and check the publisher, downloads, search and browser examples.
- Run `./hum export site` for static hosting. Publish only `.hum/site/` with directory indexes enabled. Full builds audit and compile the two bundled starters from their generated folders. The first export downloads and verifies pinned Go modules and browser SQLite files.

## Choose a focused check

In a trusted Git checkout, run `./hum test changed --plan --json` to inspect the commands for staged, unstaged and untracked files. Run `./hum test changed` for logs or add `--json` for step results. A plan or no changes returns `ok: false` without running tests. Shared or unknown paths stop with `full_required` until you opt in with `--allow-full`. Check the prerequisites below first. The runner omits optional `HUM_TEST_*` services, stops on the first failure and never replaces CI.

- `node --test tests/new.test.mjs` checks offline installation, verification and generation. `bash site/build.sh --cli DIR` creates the same standard-library-only host test build, without embedded app workers.
- `bash tests/first-run.sh /absolute/path/to/hum` checks the actual release binary with no compiler or container tools on its search path. Run `CGO_ENABLED=0 go -C deploy/sqlite test -run '^TestPreview' .` for its in-memory SQLite driver.
- `bash tests/edited-build.sh /absolute/path/to/hum --vm` checks an installed VM kit. On Apple Silicon use `--mac` for Linux output or `--mac-native` to run the actual ARM64 executable. Each builds edited sources, replaces a tampered project output, rejects a failed replacement and rechecks permissions after an expectation-only change. Use `--fresh` on individual builds to compare against an uncached run. Normal native tests do not download compilers or boot VMs.
- `HUM_TEST_TRIAGE_PREVIEW_BUILD=1 node --test --test-name-pattern='preview checks custom routes' tests/triage.test.mjs` builds one modified project and checks actual role grants.
- `./hum test bench` checks the load generator and evidence readers without building apps.
- `./hum test http` builds the native counter and exercises real sockets, descriptor limits and shutdown. Use `--no-build` only for harness edits; it reuses the previous executable.
- `node --test tests/watch.test.mjs` exercises save, rebuild and shutdown without a compiler. `./hum test changed` selects it for watcher test edits and also checks hosted starter generation for `host/watch.mjs` edits.
- `./hum watch examples/desk` checks edits to the checklist. A failed build leaves the last working version in place. Stop with Ctrl+C.

For a full checkout run, build once before testing the browser exports:

```sh
./hum test native
HUM_BROWSER=chrome ./hum test hosted
bash site/build.sh
HUM_BROWSER=chrome npm run test:browser
HUM_BROWSER=chrome npm run test:site
HUM_BROWSER=chrome npm run test:export
```

For host-only edits, `./hum test hosted --build-only` builds the full target set and runs the library tests. Repeat `HUM_BROWSER=chrome ./hum test hosted --no-build` against those executables. This does **not** check source freshness. After changing Rattle code, build rules or the compiler, run the combined command again.

CI splits `--build-only` into `release` (the site, demos, packaged apps, container targets and library tests) and `runtime` (the other apps and benchmarks) in separate clean checkouts. Neither group is a full check. The runtime tests require both groups from the same workflow run.

Optional integration tests create and drop tables. Use **eight separate empty disposable PostgreSQL databases** for `HUM_TEST_POSTGRES`, `HUM_TEST_RECOVERY_POSTGRES`, `HUM_TEST_DISPATCH`, `HUM_TEST_CATALOG`, `HUM_TEST_FIELDNOTES`, `HUM_TEST_TRIAGE`, `HUM_TEST_ONCALL` and `HUM_TEST_JOBS`. Use a disposable Redis URL for `HUM_TEST_REDIS`. Never use an application database.

Set `HUM_TEST_NATIVE_PG=1` and `HUM_TEST_NATIVE_TLS=1` for isolated Docker clusters, `HUM_TEST_OTLP_TLS=1` for collector certificate checks or `HUM_TEST_S3_GATEWAY` to the [VersityGW v1.12.0](https://github.com/versity/versitygw/releases/tag/v1.12.0) executable. `HUM_TEST_PACKAGE_GITHUB=1` checks a pinned public dependency.

## Builds and releases

The launcher pins an [unofficial compiler image](https://github.com/martinshane/rattle-toolchain). The default `checked=take` trusts prechecked upstream results and checks Hum’s own contracts. To recheck upstream, use a [local Linux toolchain](https://hardt-llc.github.io/hum/docs/native.html#local-rattle) and `bazel build --override_module=rattle="$HUM_LOCAL_RATTLE" --config=recheck //examples/desk`. Use only trusted action caches from the same toolchain. Tests still run on a cache hit.

[Pages CI](https://github.com/Hardt-LLC/hum/actions/workflows/pages.yml) narrows checks only on a successfully published base. Guide edits keep the matching tutorial, audit or native preview checks. CLI distribution changes also exercise installed starters, model upgrades and Linux packaging. Shared or unrecognized changes get the full suite, including the native board and runtime integration tests. These tests use binaries from the same run. For an exact match to a verified PR, `main` rebuilds the site and downloads rather than publishing PR artifacts. Select **Run workflow** on `main` for full checks and Linux release archives.

Pages publishes the installer and four CLI binaries under `builds/COMMIT/`. For a tagged release, use a clean checkout of the checked commit, set `cliVersion` in `site/publisher/cli.go` before tagging and run `GITHUB_SHA=$(git rev-parse HEAD) bash site/build.sh --release DIR`. Publish the contents together on the matching GitHub release. The installer in that directory pins the release assets, not the rolling Pages build.

When starter framework files change, prepend the **previous** release’s SHA-256 for each changed path to `native/portable/upgrade_history.go` (empty for a new file). Use verified release archives, not the project being upgraded. Check native and hosted starters, including Triage and database apps. Keep app sources and configuration out of the upgrade set. Verify `hum upgrade --json` against a previous project, apply to a disposable copy, then require a second plan to report `current`.

The optional VM compiler pack is pinned independently in `native/toolchain/vm_pin.go`. When `lib/hum` or the compiler changes, use a trusted release cache and `/bin/bash native/toolchain/kit/build.sh "$PWD/.hum/kit.tar"`. Compress with `gzip -n -2 -c .hum/kit.tar > hum-rattle-3237c1496.tar.gz`. Update the release tag, sizes and SHA-256 pins of both files and the hash of `tar -xOf .hum/kit.tar library.sha256`. Publish only the compressed pack beside the corresponding GitHub release, not on Pages. Verify it first with `hum toolchain install --vm --from /absolute/dir` using that archive, the pinned Kata substrate archive and, on macOS, `vfkit`. Never accept a manifest from the app.

For the experimental Apple Silicon kit, start from a clean [macos-arm64 host port](https://github.com/roscopeco/rattle/tree/5a4ea32c0131410eeeecd852e735c43165920990) in `PORT_ROOT`. Use Python 3.12+, absolute paths without spaces and an isolated Cargo home. From a pristine generated `COUNTER` in the release image, export `bash host/bazel.sh aquery --config=recheck --output=jsonproto 'mnemonic("Rattle.*", deps(//app:app))'` to `graph.json`. From the Hum checkout on the Mac:

```sh
patch -d "$PORT_ROOT" -p1 -F0 < native/toolchain/kit/mac-host.patch
export RUSTUP_TOOLCHAIN=nightly-2026-08-15
rustup component add llvm-tools-preview
(cd "$PORT_ROOT/port-macos/antt-link" && cargo fetch --locked --target aarch64-apple-darwin)
bash native/toolchain/kit/mac.sh "$PORT_ROOT" "$COUNTER" "$PWD/graph.json" "$PWD/.hum/kit.tar" "$PWD/hum-rattle-3237c1496-darwin-arm64.tar.gz"
```

The script profiles the verifier on trusted dependency checks, not on users’ apps. It discards training artifacts, checks self-host MIR and rebuilds the checked logic, standard library and Hum proofs with the exact compiler being distributed. Never re-sign or replace it after this step. Set the release, archive length and both digests in `native/toolchain/mac_pin.go`, test `hum toolchain install --mac --from /absolute/dir` and compare edited builds with `--vm` before publishing.

For the optional Mac output kit, use Apple Silicon, Apple command line tools, Rust 1.93.1 via rustup and Python 3.12+. Download the [port source archive](https://codeload.github.com/roscopeco/rattle/tar.gz/5a4ea32c0131410eeeecd852e735c43165920990) and [LLVM tools](https://static.rust-lang.org/dist/2026-02-12/llvm-tools-1.93.1-aarch64-apple-darwin.tar.xz). Run `python3 -B native/toolchain/kit/macho.py PORT.tar.gz LLVM.tar.xz hum-rattle-3237c1496-macho-arm64.tar.gz`. It checks the inputs, builds and tests the runtime, and prints the backend pins for `native/toolchain/mac_pin.go`. Place both Mac archives in one directory for `hum toolchain install --mac-native --from /absolute/dir`. Publish only changed archives on their respective pinned releases.
