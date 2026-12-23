# Sourced by the account editor and the container launcher. Never pass a
# credential to an external program in argv, or expose the parent directory.
set +x
account_fingerprint() {
    local result
    if command -v sha256sum >/dev/null; then
        result=$(printf 'hum-account-v1\0%s\0%s' "$1" "$2" | sha256sum) || return 1
    else
        result=$(printf 'hum-account-v1\0%s\0%s' "$1" "$2" | shasum -a 256) || return 1
    fi
    [[ ${result%% *} =~ ^[0-9a-f]{64}$ ]] || return 1
    printf '%s' "${result%% *}"
}

# Resolve only the binding for this generation. Match keys.Owner and Keys::load:
# an absent file starts a generation, an invalid file cannot start a new one.
account_owner() {
    local file=$1 parent=${1%/*} meta value
    fingerprint=$(account_fingerprint "$2" "$3") || return 1
    binding=$file.$fingerprint.owner
    owner=$fingerprint
    if [[ ! -e $binding && ! -L $binding ]]; then binding=; return 0; fi
    [[ -f $binding && ! -L $binding && -d $parent && ! -L $parent ]] || return 1
    if [[ $OSTYPE = darwin* ]]; then
        [[ $(stat -f '%u:%Lp' "$parent") = "$UID:700" ]] || return 1
        [[ $(LC_ALL=C /bin/ls -ldne "$parent") != *$'\n'* && $(LC_ALL=C /bin/ls -ldne "$binding") != *$'\n'* ]] || return 1
        meta=$(stat -f '%u:%l:%Lp:%z' "$binding") || return 1
    else
        [[ $(stat -c '%u:%a' -- "$parent") = "$UID:700" ]] || return 1
        meta=$(stat -c '%u:%h:%a:%s' -- "$binding") || return 1
    fi
    [[ $meta =~ ^$UID:1:(400|600):64$ ]] || return 1
    value=$(<"$binding") || return 1
    [[ $value =~ ^[0-9a-f]{64}$ ]] || return 1
    owner=$value
}
