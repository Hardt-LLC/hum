#!/usr/bin/env bash
set -euo pipefail
fail() { echo "pg-tunnel: $*" >&2; exit 1; }
[[ $# = 2 && $2 =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$ ]] || fail 'Usage: ./hum pg-tunnel {up|socket|down} NAME'
name="hum-pg-$2"
label=org.hum.native-pg-tunnel

case "$1" in
    socket|down)
        info=$(docker container inspect --format "{{if eq (index .Config.Labels \"$label\") \"1\"}}{{.Id}} {{.State.Running}} {{range .Mounts}}{{if and (eq .Destination \"/pg\") (eq .Type \"volume\")}}{{.Name}}{{end}}{{end}}{{end}}" "$name")
        read -r id running volume <<<"$info"
        [[ -n $id && -n $volume ]] || fail 'Not a Hum PostgreSQL connector.'
        if [[ $1 = socket ]]; then
            [[ $running = true ]] || fail 'PostgreSQL connector is not running.'
            printf '%s\n' "$volume"; exit
        fi
        users=$(docker ps -aq --no-trunc --filter "volume=$volume")
        [[ $users = "$id" ]] || fail 'Remove application containers using the socket first.'
        exec docker rm -fv "$id" ;;
    up) ;;
    *) fail 'Usage: ./hum pg-tunnel {up|socket|down} NAME' ;;
esac

export HUM_PG_PORT=${HUM_PG_PORT:-5432}
[[ ${HUM_PG_HOST:-} =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || fail 'HUM_PG_HOST must be one certificate DNS hostname or IPv4 address.'
if [[ ${HUM_PG_FALLBACK_HOST+x} ]]; then
    [[ $HUM_PG_FALLBACK_HOST =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || fail 'HUM_PG_FALLBACK_HOST must be one certificate DNS hostname or IPv4 address.'
fi
if [[ ${HUM_PG_CLIENT_CERT_FILE+x} || ${HUM_PG_CLIENT_KEY_FILE+x} ]]; then
    [[ -n ${HUM_PG_CLIENT_CERT_FILE:-} && -n ${HUM_PG_CLIENT_KEY_FILE:-} ]] || fail 'Set both HUM_PG_CLIENT_CERT_FILE and HUM_PG_CLIENT_KEY_FILE to enable client certificates.'
fi
[[ $HUM_PG_PORT =~ ^[1-9][0-9]{0,4}$ && $HUM_PG_PORT -le 65535 ]] || fail 'Invalid HUM_PG_PORT.'
[[ ${HUM_PG_USER:-} =~ ^[a-zA-Z_][a-zA-Z0-9_]{0,62}$ && ${HUM_PG_DATABASE:-} =~ ^[a-zA-Z_][a-zA-Z0-9_]{0,62}$ ]] || fail 'Set HUM_PG_USER and HUM_PG_DATABASE to the native application role and database identifiers.'
network=${HUM_PG_NETWORK:-bridge}
[[ $network =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ && $network != host && $network != none ]] || fail 'Use a Docker bridge network for HUM_PG_NETWORK.'
file_path() {
    local path=$1 parent
    [[ $path = /* && -f $path && ! -L $path ]] || fail 'Set credential and CA paths to absolute regular files (not symlinks).'
    # Docker normalizes dot-dot lexically. Resolve the physical parent first so
    # that the checked file, permissions and bind mount all refer to the same inode path.
    parent=$(cd -P -- "${path%/*}/" && printf '%s.' "$PWD") || fail 'Cannot resolve mounted file directory.'
    path=${parent%.}/${path##*/}
    [[ $path != *[,:\"$'\n'$'\r']* ]] || fail 'Mounted file paths cannot contain commas, quotes, colons or line breaks.'
    printf '%s\n' "$path"
}
HUM_PG_CA_FILE=$(file_path "${HUM_PG_CA_FILE:-}")
HUM_PG_PASSWORD_FILE=$(file_path "${HUM_PG_PASSWORD_FILE:-}")
mode() { stat -c '%a' -- "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
private_file() {
    local perm parent
    perm=$(mode "$1")
    parent=$(mode "$(dirname "$1")")
    (( (8#$perm & 022) == 0 && ((8#$perm & 077) == 0 || (8#$parent & 077) == 0) )) || fail 'Use a private secret file or a 0700 secret directory; do not grant group/other write permission.'
}
private_file "$HUM_PG_PASSWORD_FILE"
mounts=(--mount "type=bind,src=$HUM_PG_PASSWORD_FILE,dst=/run/password,readonly")
if [[ ${HUM_PG_CLIENT_CERT_FILE+x} ]]; then
    cert=$(file_path "$HUM_PG_CLIENT_CERT_FILE")
    key=$(file_path "$HUM_PG_CLIENT_KEY_FILE")
    private_file "$key"
    mounts+=(--mount "type=bind,src=$cert,dst=/run/client.crt,readonly" --mount "type=bind,src=$key,dst=/run/client.key,readonly"
        -e HUM_PG_CLIENT_CERT_FILE=/run/client.crt -e HUM_PG_CLIENT_KEY_FILE=/run/client.key)
fi
[[ $(docker network inspect --format '{{.Driver}}' "$network") = bridge ]] || fail 'Expected an existing Docker bridge network.'

src=$(cd "$(dirname "$0")/../deploy/pg-tunnel" && pwd)
# Never send the project or an operator's credentials to the builder.
image=$(tar -C "$src" -cf - Dockerfile main.go go.mod go.sum | docker build -q -)
# Anonymous volume copied from the image's private /pg directory. Never adopt a pre-existing socket directory.
id=$(docker create --name "$name" --label "$label=1" --network "$network" --read-only --cap-drop ALL \
    --security-opt no-new-privileges --ulimit core=0 --pids-limit 64 --memory 96m --user 65534:65534 \
    --mount type=volume,dst=/pg --mount "type=bind,src=$HUM_PG_CA_FILE,dst=/run/ca.crt,readonly" \
    "${mounts[@]}" -e HUM_PG_HOST -e HUM_PG_FALLBACK_HOST -e HUM_PG_PORT -e HUM_PG_USER -e HUM_PG_DATABASE "$image")
trap 'docker rm -fv "$id" >/dev/null' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker start "$id" >/dev/null
if ! docker exec "$id" /pg-tunnel wait >/dev/null 2>&1; then
    docker logs "$id" >&2
    fail 'Connector did not start.'
fi
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/pg"}}{{.Name}}{{end}}{{end}}' "$id"
trap - EXIT
