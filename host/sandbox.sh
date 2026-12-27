#!/usr/bin/env bash
# Linux/amd64 only. Never execute a candidate on the host, even for --version.
set -euo pipefail
umask 077
fail() { printf 'Hum sandbox: %s\n' "$*" >&2; exit 2; }
usage() {
    cat <<'HELP'
Usage: bash host/sandbox.sh doctor
       bash host/sandbox.sh build <build|test> PACKAGE [PACKAGE ...]  # tar to stdout
       bash host/sandbox.sh worker /absolute/static-app [ARGS ...]
       bash host/sandbox.sh sql /absolute/static-hum-sqlite preview
       bash host/sandbox.sh serve /absolute/static-app PORT

Requires non-root Linux/amd64, unprivileged user, mount, IPC, PID, UTS and network
namespaces, non-setuid /usr/bin/bwrap (0.8+), util-linux unshare with
--map-current-user, seccomp and /proc. Linux 5.14+ provides namespace-aware
process accounting. Runtime sandboxes have a hard ceiling of 32 tasks. No Docker,
privilege escalation or unsandboxed fallback. Workers/SQL receive only the
read-only executable and stdio; no sockets or host home. Serve passes one
127.0.0.1 listener to a trusted static Hum relay (HUM_SANDBOX_RELAY); the app
still runs on its own network. Probes/time limits belong to the caller.

Build/doctor additionally require AVX2, distro build-essential, Bash, coreutils,
tar/gzip and an installed Bazel 9.3.1 (absolute HUM_SANDBOX_BAZEL or bazel on
PATH). Set HUM_SANDBOX_RATTLE to the absolute trusted, pristine upstream rattle/
module with build/rattle, unpacked build/checked/*.tar, build/notices, sibling
antt/, x86-model/, LICENSE and NOTICE. Install a vetted Bazel vendor directory
with registry metadata and its matching MODULE.bazel.lock. Default vendor path:
~/.local/share/hum/rattle-3237c1496/vendor;
override with HUM_SANDBOX_VENDOR. The toolchain install prepares this separately.
For manual provisioning, in a pristine trusted Hum source checkout (never a user
project) on compatible Linux with the pinned Bazel and Rattle, run for example:
  "$HUM_SANDBOX_BAZEL" --ignore_all_rc_files --batch vendor --lockfile_mode=update \
    --define=checked=take --override_module=rattle="$HUM_SANDBOX_RATTLE" \
    --vendor_dir="$HUM_SANDBOX_VENDOR" --repository_cache="$HUM_SANDBOX_VENDOR/_downloads" \
    --repo_contents_cache= //examples/triage //lib/hum:hum_test
  cp MODULE.bazel.lock "$HUM_SANDBOX_VENDOR/MODULE.bazel.lock"
Include other required targets when preparing the vendor (re-vendor on changes).
A download cache alone is not a registry. Builds never fetch from the network.

Only declared build inputs are exposed: Bazel configuration, selected packages
and Hum libraries/packages' BUILD.bazel, src/{*.rt,*.rs,*.css,*.js,*.sql,*.md,
*.txt} and *.antt proof/spec files. Treat these inputs, distro tools, the Rattle
install and vendor as public to build actions; never embed secrets in them.
The output/cache is a dedicated, caller-owned 0700 directory per project under
HUM_SANDBOX_CACHE (default ~/.cache/hum-sandbox), outside the workspace. Never
share/reuse it with another trust domain or put host data, links or sockets in it.
This is not a VM or a build resource quota: use a suitably limited build host.
HELP
}

# Emit Linux classic BPF (struct sock_filter) in x86 little-endian byte order.
bpf() {
    local bytes k=$(($4))
    printf -v bytes '\\%03o\\000\\%03o\\%03o\\%03o\\%03o\\%03o\\%03o' "$1" "$2" "$3" "$((k & 255))" "$((k >> 8 & 255))" "$((k >> 16 & 255))" "$((k >> 24 & 255))"
    printf '%b' "$bytes"
}
filter() {
    local deny=0x50001 allow=0x7fff0000 n
    bpf 32 0 0 4; bpf 21 1 0 0xc000003e; bpf 6 0 0 0x80000000  # native audit arch
    bpf 32 0 0 0; bpf 53 0 1 0x40000000; bpf 6 0 0 "$deny"     # reject x32 ABI
    # Host keyrings, cross-process memory/fds, perf, BPF and io_uring do not
    # belong to a build/app. Ring operations must not bypass socket filtering.
    local -a blocked=(101 248 249 250 298 310 311 321 425 426 427 438)
    case $1 in worker|sql) blocked+=(41 53);; esac
    for n in "${blocked[@]}"; do bpf 21 0 1 "$n"; bpf 6 0 0 "$deny"; done
    if [[ $1 != worker && $1 != sql ]]; then
        # Network namespaces don't isolate every socket family (e.g. VSOCK).
        bpf 21 1 0 41; bpf 21 0 5 53; bpf 32 0 0 16
        bpf 21 3 0 1; bpf 21 2 0 2; bpf 21 1 0 10; bpf 6 0 0 "$deny"
    fi
    bpf 6 0 0 "$allow"
}
absolute_executable() { [[ $1 = /* && -f $1 && -x $1 && ! -L $1 ]] || fail 'expected an absolute, regular executable (not a symlink)'; }

limited() {
    # Set NPROC in a fresh, mapped user namespace, before bwrap creates its
    # nested execution namespace. This limits this launch's tasks, rather than
    # treating unrelated desktop processes under the same login as its budget.
    exec /usr/bin/env -i /usr/bin/unshare --map-current-user /bin/bash -ec '
        n=$(ulimit -Su); if [[ $n = unlimited || $n -gt 32 ]]; then n=32; fi
        ulimit -u "$n"; exec "$@"' hum-limit "$@"
}

# A bwrap --file consumes and closes its fd. Verify the *opened* input, not
# an earlier realpath of a mutable source name. The file is copied into tmpfs;
# the resulting source tree is read-only and contains no host IPC endpoints.
source_file() {
    local rel=$1 expected=$2 base=${3:-$work} fd actual
    [[ -f $base/$rel ]] || fail "expected regular source: $rel"
    exec {fd}<"$base/$rel"
    IFS= read -r -d '' actual < <(readlink -z "/proc/$$/fd/$fd") || fail 'cannot pin source input'
    [[ $actual = "$base/$expected" && -f /proc/$$/fd/$fd && $(stat -Lc %h "/proc/$$/fd/$fd") = 1 ]] || fail "source link outside its declared input: $rel"
    args+=(--file "$fd" "/workspace/$rel")
}
project_sources() {
    local pkg sub rel link expected
    local -A seen=()
    source_file MODULE.bazel MODULE.bazel; source_file .bazelrc .bazelrc; source_file .bazelversion .bazelversion
    source_file host/build.sh host/build.sh "${scripts%/*}"; source_file host/bazel.sh host/bazel.sh "${scripts%/*}"
    # Upstream build.sh distinguishes its own full test list by this marker.
    if [[ -f host/new.mjs ]]; then exec 5</dev/null; args+=(--file 5 /workspace/host/new.mjs); fi
    shopt -s nullglob globstar
    for pkg in "$@" lib/* hum_packages/*; do
        [[ ! ${seen[$pkg]+x} ]] || continue; seen[$pkg]=1
        [[ -f $pkg/BUILD.bazel ]] || continue
        source_file "$pkg/BUILD.bazel" "$pkg/BUILD.bazel"
        for sub in src specs proofs lemmas; do
            for rel in "$pkg/$sub"/**/*; do
                case $rel in
                    "$pkg/src/"*.rt|"$pkg/src/"*.rs|"$pkg/src/"*.css|"$pkg/src/"*.js|"$pkg/src/"*.sql|"$pkg/src/"*.md|"$pkg/src/"*.txt|"$pkg/"*.antt) ;;
                    *) continue;;
                esac
                expected=$rel
                if [[ -L $rel ]]; then
                    link=$(readlink -- "$rel")
                    # Hum's shared browser assets and the guide's source listings.
                    if [[ $rel = "$pkg/src/app.css" && $link = ../app.css || $rel = "$pkg/src/app.js" && $link = ../app.js ]]; then
                        expected=$pkg/${rel##*/}
                    elif [[ $rel = site/src/*.txt && $link =~ ^\.\./\.\./examples/[a-zA-Z_][a-zA-Z_0-9]*/src/main\.rt$ ]]; then
                        expected=${link#../../}
                    else fail "unexpected source symlink: $rel"; fi
                fi
                source_file "$rel" "$expected"
            done
        done
    done
}

toolchain() {
    local r=${HUM_SANDBOX_RATTLE:-} b=${HUM_SANDBOX_BAZEL-} d asset archive download_config=''
    [[ $r = /* && -f $r/build/rattle && -x $r/build/rattle && -s $r/MODULE.bazel && -s $r/build/notices/README.md && -s $r/../LICENSE && -s $r/../NOTICE ]] || fail 'set HUM_SANDBOX_RATTLE to the installed Rattle module; see --help'
    r=$(realpath -e "$r")
    shopt -s nullglob
    local -a proofs=("$r"/build/checked/*.tar)
    ((${#proofs[@]})) || fail 'missing unpacked upstream build/checked/*.tar'
    for archive in "${proofs[@]}"; do [[ -f $archive && -s $archive ]] || fail 'invalid upstream checked archive'; done
    if [[ -z ${HUM_SANDBOX_BAZEL+x} ]]; then b=$system_bazel; fi
    [[ $b = /* && -f $b && -x $b ]] || fail 'install pinned Bazel or set absolute HUM_SANDBOX_BAZEL'
    grep -qw avx2 /proc/cpuinfo || fail 'the Rattle compiler requires AVX2'
    vendor=${HUM_SANDBOX_VENDOR-${HOME:?}/.local/share/hum/rattle-3237c1496/vendor}
    [[ $vendor = /* && -d $vendor/_registries && -s $vendor/MODULE.bazel.lock && ! -L $vendor/MODULE.bazel.lock ]] || fail 'missing offline Bazel vendor/_registries or MODULE.bazel.lock; run toolchain install or see --help'
    vendor=$(realpath -e "$vendor")
    # No host /etc, /usr/local, HOME, /run, /sys or /tmp mounts. These are
    # distro build tools and libraries, not a recursive bind of the host root.
    for d in /bin /lib /lib64 /usr/bin /usr/lib /usr/lib64 /usr/libexec /usr/include /usr/share /etc/alternatives; do
        if [[ -d $d ]]; then args+=(--ro-bind "$d" "$d"); fi
    done
    args+=(--proc /proc --dev /dev --tmpfs /tmp --ro-bind "$b" /tools/bazel
        --ro-bind "$r" /opt/rattle/rattle --ro-bind "$r/../LICENSE" /opt/rattle/LICENSE --ro-bind "$r/../NOTICE" /opt/rattle/NOTICE)
    for d in antt x86-model; do
        [[ -d $r/../$d ]] || fail "missing upstream sibling $d/"
        args+=(--ro-bind "$r/../$d" "/opt/rattle/$d")
    done
    # Bazel adjusts this link to its external repo base. Supply the right
    # link in the synthetic tree instead of handing it a writable vendor dir.
    for asset in "$vendor"/*; do
        [[ ${asset##*/} != bazel-external ]] || continue
        [[ ! -L $asset && ( -d $asset || -f $asset ) ]] || fail 'unexpected offline vendor entry'
        args+=(--ro-bind "$asset" "/vendor/${asset##*/}")
    done
    args+=(--symlink /cache/out/external /vendor/bazel-external --setenv HOME /home/build --setenv USER builder --setenv XDG_CACHE_HOME /cache/xdg
        --setenv PATH /tools:/usr/bin:/bin --setenv LC_ALL C --setenv HUM_LOCAL_RATTLE /opt/rattle/rattle --setenv HUM_SANDBOX_OFFLINE 1
        --file 6 /home/build/.bazelrc --file 7 /etc/passwd --file 8 /etc/group)
    if [[ -d $vendor/_downloads ]]; then
        # local=True repository rules aren't vendored. Their integrity-pinned
        # archives can still come from the installer's immutable download cache.
        download_config=$'\ncommon --repository_cache=/vendor/_downloads\ncommon --repo_contents_cache=/cache/contents'
    fi
    exec 6<<<$'startup --output_base=/cache/out\nstartup --output_user_root=/cache/user\ncommon --vendor_dir=/vendor\ncommon --repository_disable_download\nbuild --define=checked=take\nbuild --spawn_strategy=local\ntest --cache_test_results=no'"$download_config"
    exec 7<<<'builder:x:65534:65534:build:/home/build:/bin/bash'
    exec 8<<<'builder:x:65534:'
    rattle=$r
}
cache_mount() {
    local base=${HUM_SANDBOX_CACHE-${HOME:?}/.cache/hum-sandbox} key path protected
    [[ $base = /* ]] || fail 'HUM_SANDBOX_CACHE must name an absolute external directory'
    base=$(realpath -m "$base")
    for protected in "$work" "$vendor" "$rattle"; do
        [[ $base != "$protected" && $base != "$protected"/* && $protected != "$base"/* ]] || fail 'cache must be separate from sources and installed toolchain'
    done
    [[ $base != / && $base != "$(realpath -e "$HOME")" ]] || fail 'expected a dedicated cache, not HOME or /'
    key=$(printf '%s\0' "$work" | sha256sum); path=$base/${key%% *}
    mkdir -p -m 700 -- "$base" "$path"
    for protected in "$base" "$path"; do
        [[ ! -L $protected && $(stat -c '%u:%a' -- "$protected") = "$UID:700" ]] || fail 'cache directories must be private and caller-owned (0700)'
    done
    args+=(--bind "$path" /cache)
}

main() {
    local mode=${1:-} app='' port='' op='' p fd fdpath system_bazel='' scripts work vendor rattle relay
    system_bazel=$(type -P bazel || :); export PATH=/usr/bin:/bin
    unset GLOBIGNORE CDPATH; shopt -u dotglob failglob nocaseglob
    case $mode in
        help|--help|-h) usage; return;;
        doctor) [[ $# = 1 ]] || fail 'doctor takes no arguments';;
        build) [[ $# -ge 3 && ( $2 = build || $2 = test ) ]] || fail 'expected build <build|test> PACKAGE ...'
            op=$2; shift 2; for p do [[ $p =~ ^[a-zA-Z_][a-zA-Z0-9_]*(/[a-zA-Z_][a-zA-Z0-9_]*)*$ ]] || fail 'invalid Bazel package'; done;;
        worker|sql|serve) [[ $# -ge 2 ]] || fail 'missing executable'; app=$2; absolute_executable "$app"; shift 2
            case $mode in sql) [[ $# = 1 && $1 = preview ]] || fail 'only sql preview is supported';;
                serve) [[ $# = 1 && $1 =~ ^[1-9][0-9]{0,4}$ && $1 -le 65535 ]] || fail 'expected one TCP port (1-65535)'; port=$1;; esac;;
        *) fail 'unknown command; see --help';;
    esac
    [[ $(uname -sm) = 'Linux x86_64' && $EUID != 0 ]] || fail 'requires unprivileged Linux/amd64; no unsandboxed fallback'
    [[ -x /usr/bin/bwrap && ! -u /usr/bin/bwrap ]] || fail 'requires non-setuid /usr/bin/bwrap and unprivileged namespaces'
    [[ -d /proc/self/fd ]] || fail 'requires Linux procfs'
    # bwrap intentionally passes caller-opened descriptors to its child. Close
    # all non-stdio descriptors before opening any *designated* setup fds. This
    # function is parsed in full before we close Bash's script input descriptor.
    for fdpath in /proc/self/fd/*; do fd=${fdpath##*/}; if ((fd > 2)); then exec {fd}>&-; fi; done
    ulimit -c 0
    exec 4< <(filter "$mode")
    local -a args=(--unshare-user --disable-userns --unshare-pid --unshare-ipc --unshare-uts --unshare-net
        --hostname hum --uid 65534 --gid 65534 --new-session --die-with-parent --cap-drop ALL --clearenv --seccomp 4)
    case $mode in
        worker|sql)
            limited /usr/bin/bwrap "${args[@]}" --ro-bind "$app" /app --chdir / --remount-ro / -- /app "$@";;
        serve)
            relay=${HUM_SANDBOX_RELAY:-}; absolute_executable "$relay"
            limited "$relay" sandbox-relay listen "$port" /usr/bin/bwrap "${args[@]}" --ro-bind "$app" /app --ro-bind "$relay" /relay --chdir / --remount-ro / -- /relay sandbox-relay forward "$port" </dev/null;;
        build|doctor)
            scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P); work=$(pwd -P)
            toolchain
            local version_check='[[ $(bazel --version) = "bazel 9.3.1" ]] || { echo "Expected Bazel 9.3.1" >&2; exit 1; }'
            if [[ $mode = doctor ]]; then
                limited /usr/bin/bwrap "${args[@]}" --tmpfs /cache --chdir /tmp --remount-ro / -- /bin/bash -ec "$version_check"'
                    for tool in bash tar gzip mktemp cp; do command -v "$tool" >/dev/null; done
                    echo "Sandbox launched: Linux/amd64 AVX2, user/mount/pid/network isolation, Bazel 9.3.1 and installed Rattle checked archives. Build dependency coverage is target-specific."' </dev/null
            fi
            cache_mount; args+=(--ro-bind "$vendor/MODULE.bazel.lock" /workspace/MODULE.bazel.lock)
            for p do [[ -f $p/BUILD.bazel ]] || fail "missing package $p/BUILD.bazel"; done
            project_sources "$@"
            exec /usr/bin/env -i /usr/bin/bwrap "${args[@]}" --chdir /workspace --remount-ro / -- /bin/bash -ec "$version_check"'; exec /bin/bash host/build.sh "$@"' hum-build "$op" "$@" </dev/null;;
    esac
}
main "$@"
