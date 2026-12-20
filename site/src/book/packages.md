# Pin a Rattle library

A Hum package is a tree of Rattle source, not an executable installer. Hum imports the modules under `src/`, writes its own Bazel rule and records a SHA-256 digest for each module in `hum-packages.lock`. Building uses the local files under `hum_packages/`; it never resolves a tag or fetches a library.

## Install the published records library {#install}

Start with an API starter so there's already a consumer of `hum_records::routes` and `hum_records::MIGRATIONS`:

```
./hum new --api records-client
cd records-client
./hum package install hum_records github Hardt-LLC/hum 63227cda8dea90f99c4bf3866ff692f5847fc8be lib/hum_records
./hum package list
```

This imports the public library from Hum `v0.1.0-alpha.10`. The **commit**, not the release name, is the pin. Its `src/lib.rt` has SHA-256 `f4613263d537f217492c5082aeafd7b1f3e6ca841a546f8d520c3cf0205b77db`. GitHub installs require HTTPS access to `api.github.com` and `raw.githubusercontent.com`; there is no token, Git checkout or archive extraction. Use `.` as the package path when `src/lib.rt` is at the repository root.

In `app/BUILD.bazel`, replace `//lib/hum_records` with `//hum_packages/hum_records`. Leave the other dependencies and `app/src/main.rt` unchanged. The generated rule exports a library with the installed name; the existing import in Rattle still works.

```
./hum package verify
./hum build
./hum serve
```

From another terminal, `curl -i --json '{"body":"First edition"}' http://127.0.0.1:4317/records/first` returns `201` on a fresh database. `GET /records/first` returns the stored body. The bundled copy at `lib/hum_records` is no longer a dependency of this app.

For an unpublished library, place a snapshot in the project, for example `snapshots/notices/src/lib.rt`, then run `./hum package install notices local snapshots/notices`. Use `//hum_packages/notices` in your app's `deps`. The snapshot path is project-relative; absolute paths, `..` and symlinks are not supported. Snapshot the **source**, not someone else's generated build tree.

## Verify offline and restore a clean checkout {#restore}

Commit `hum-packages.lock` and the app's updated `BUILD.bazel`. Commit `hum_packages/` too for offline builds; alternatively commit each local input snapshot or keep its exact bytes available at the locked path. Preserve the upstream license and notices when redistributing code. Only Rattle modules are imported, not neighboring license files.

```
./hum package list
./hum package restore
./hum package verify
```

`list` reads the lock. `verify` checks the exact installed set, module digests and generated build rules **without network access**. `restore` verifies everything already installed, then recreates *missing packages* using the lock. On a clean online checkout, GitHub modules come from their exact commit and must match their locked hashes. If every package is already present, neither the network nor the original snapshots are needed. Offline package resolution does not install the compiler image or runtime dependencies.

Restore never repairs modified files in place or silently changes the lock. If verification reports drift, inspect the change. To discard edits to one package, move its entire directory **outside** `hum_packages/` and run `restore`. If a local input changed, recover its original bytes first. Simultaneous writers are refused. After a killed writer, confirm no package command is running, move `.hum-package-write` out of the project if present, then run `restore`.

The lock is a review boundary, not a publisher signature. Review the source and lock together, and build in a trusted workspace. Hum does not execute upstream build files, hooks or install scripts. Packages must have a `src/lib.rt`; only `.rt` files and nonempty module directories with lowercase ASCII identifier names are supported below `src/`. The generated library depends on Hum and Rattle's standard library only: there is no registry, version solver, transitive installation or native build step. Each library is limited to 256 modules, 1 MiB per module and 8 MiB total.
