#!/usr/bin/env bash
# --refusals needs no Linux toolchain; the full test needs an unprivileged
# Linux/amd64 AVX2 host, bubblewrap, Go, curl, and a static portable Hum relay.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
sandbox=(bash "$root/host/sandbox.sh")
dir=$(mktemp -d); relay_pid=''
cleanup() {
    if [[ $relay_pid ]]; then kill "$relay_pid" 2>/dev/null || :; wait "$relay_pid" 2>/dev/null || :; fi
    rm -rf -- "$dir"
}
trap cleanup EXIT
reject() {
    if "$@" >"$dir/stdout" 2>"$dir/stderr"; then echo 'unexpected sandbox success' >&2; exit 1; fi
    [[ ! -s $dir/stdout && -s $dir/stderr ]]
}
"${sandbox[@]}" --help >/dev/null
printf '#!/bin/sh\necho UNSANDBOXED > "%s"\n' "$dir/escaped" > "$dir/payload"
chmod 700 "$dir/payload"
reject "${sandbox[@]}" worker relative
reject "${sandbox[@]}" sql "$dir/payload" listen
reject "${sandbox[@]}" serve "$dir/payload" 65536
reject "${sandbox[@]}" build build ../app
reject "${sandbox[@]}" build run app
reject env HUM_LOCAL_RATTLE=/ HUM_SANDBOX_RATTLE=/missing "${sandbox[@]}" build test app
# The payload's /bin/sh is absent from the worker root (and unsupported hosts
# must not run it either). Neither failure path may silently execute it locally.
reject "${sandbox[@]}" worker "$dir/payload"
[[ ! -e $dir/escaped ]]
if [[ ${1:-} = --refusals ]]; then exit 0; fi
[[ $# = 0 && $(uname -sm) = 'Linux x86_64' && $EUID != 0 ]] || { echo 'Full sandbox test needs unprivileged Linux/amd64; use --refusals on other hosts.' >&2; exit 1; }
: "${HUM_SANDBOX_RELAY:?Set to the static portable Hum executable}"
cat > "$dir/probe.go" <<'GO'
package main
import ("fmt"; "io"; "net"; "net/http"; "os"; "syscall")
func main() {
    if len(os.Args)==2 && os.Args[1]=="--free-port" {ln,e:=net.Listen("tcp4","127.0.0.1:0"); if e!=nil {panic(e)}; fmt.Print(ln.Addr().(*net.TCPAddr).Port); ln.Close(); return}
    var tasks syscall.Rlimit; if err:=syscall.Getrlimit(6,&tasks); err!=nil || tasks.Max>32 {panic("unbounded tasks")}
    if len(os.Args) == 4 && os.Args[1] == "--hum-local" && os.Args[3] == "1" {
        if _,err:=syscall.Getsockname(3); err==nil {panic("host listener passed to app")}
        ln, err := net.Listen("tcp4", "127.0.0.1:"+os.Args[2]); if err != nil {panic(err)}
        http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){fmt.Fprint(w,"sandboxed")})); return
    }
    for _, key := range []string{"HUM_TEST_SECRET","SSH_AUTH_SOCK","HOME"} {if _,ok:=os.LookupEnv(key); ok {panic(key)}}
    for _, name := range []string{"/etc/passwd","/proc/self","/workspace","/tmp","/run","/bin/sh"} {if _,err:=os.Stat(name); !os.IsNotExist(err) {panic(name)}}
    if err:=os.WriteFile("/new",nil,0600); err==nil {panic("writable root")}
    for _,family:=range []int{syscall.AF_INET,syscall.AF_UNIX} {if _,err:=syscall.Socket(family,syscall.SOCK_STREAM,0); err!=syscall.EPERM {panic("socket available")}}
    var st syscall.Stat_t; if syscall.Fstat(66,&st)==nil {panic("leaked descriptor")}
    fmt.Print(os.Args[1],":"); io.Copy(os.Stdout,os.Stdin)
}
GO
CGO_ENABLED=0 go build -trimpath -o "$dir/probe" "$dir/probe.go"
exec 66<"$dir/payload"
export HUM_TEST_SECRET=sensitive SSH_AUTH_SOCK="$dir/socket"
[[ $(printf 'pipe' | "${sandbox[@]}" worker "$dir/probe" 'literal *;') = 'literal *;:pipe' ]]
[[ $(printf 'sql' | "${sandbox[@]}" sql "$dir/probe" preview) = preview:sql ]]
# Choose a free port rather than assuming a particular developer port is free.
port=$("$dir/probe" --free-port)
"${sandbox[@]}" serve "$dir/probe" "$port" & relay_pid=$!
[[ $(curl --noproxy '*' -fsS --retry 5 --retry-connrefused --retry-delay 1 --max-time 2 "http://127.0.0.1:$port/") = sandboxed ]]
kill "$relay_pid"; wait "$relay_pid" || :; relay_pid=''
# Exercise the real build/tar boundary with a tiny compiler stand-in, not a
# multi-gigabyte proof build. Its success requires the source/cache isolation.
export HUM_SANDBOX_RATTLE="$dir/install/rattle" HUM_SANDBOX_BAZEL="$dir/bazel" HUM_SANDBOX_CACHE="$dir/cache" HUM_SANDBOX_VENDOR="$dir/vendor"
mkdir -p "$HUM_SANDBOX_RATTLE/build/checked" "$HUM_SANDBOX_RATTLE/build/notices" "$dir/install/antt" "$dir/install/x86-model" "$dir/vendor/_registries" "$dir/project/app/src" "$dir/project/lib/hum/src" "$dir/project/host"
echo '{}' > "$dir/vendor/MODULE.bazel.lock"
cp "$dir/probe" "$HUM_SANDBOX_RATTLE/build/rattle"
for f in MODULE.bazel build/checked/core.tar build/notices/README.md ../LICENSE ../NOTICE; do echo present > "$HUM_SANDBOX_RATTLE/$f"; done
cp "$root"/{.bazelrc,.bazelversion,MODULE.bazel} "$dir/project/"
cp "$root/host"/{bazel,build}.sh "$dir/project/host/"
printf 'app' > "$dir/project/app/src/main.rt"
for ns in mnt user pid net ipc; do
    printf '%s %s\n' "$ns" "$(readlink "/proc/self/ns/$ns")"
done > "$dir/project/app/src/namespaces.txt"
echo 'rule' > "$dir/project/app/BUILD.bazel"; echo private > "$dir/project/.env"; echo secret > "$dir/project/app/src/.env"
cat > "$dir/bazel" <<'SH'
#!/bin/bash
set -eu
if [[ $1 = --version ]]; then echo 'bazel 9.3.1'; exit; fi
[[ $(<app/src/main.rt) = app && ! -e .env && ! -e app/src/.env && ! -e /etc/shadow && -z ${HUM_TEST_SECRET+x} && ! -e /proc/self/fd/66 ]]
while read -r ns host; do [[ $(readlink "/proc/self/ns/$ns") != "$host" ]]; done <app/src/namespaces.txt
grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status
grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status
! read -r secret || exit 1
! (echo corrupt >app/src/main.rt) || exit 1
! (echo corrupt >"$HUM_LOCAL_RATTLE/build/notices/README.md") || exit 1
printf cached > /cache/action
for arg do case $arg in --symlink_prefix=*) bin=${arg#*=}bin;; esac; done
mkdir -p "$bin/app"; echo checked > "$bin/app/app.verdict"; printf 'artifact' > "$bin/app/app"
SH
chmod 700 "$dir/bazel"
cd "$dir/project"
"${sandbox[@]}" doctor >&2
printf 'not build input\n' | "${sandbox[@]}" build build app > "$dir/result.tar"
[[ $(tar -xOf "$dir/result.tar" app/app) = artifact && $(<app/src/main.rt) = app ]]
tar -xOf "$dir/result.tar" rattle-licenses.tar.gz | tar -tz | grep -Fx 'upstream/NOTICE' >/dev/null
reject env HUM_SANDBOX_CACHE="$PWD" "${sandbox[@]}" build test app
reject env HUM_SANDBOX_BAZEL=/usr/bin/true "${sandbox[@]}" build build app
ln -s "$dir/project/.env" app/src/credentials.rt
reject "${sandbox[@]}" build build app
