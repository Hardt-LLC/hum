#!/usr/bin/env bash
# Manage the listener's account snapshot offline. Never pass a credential as argv.
set +x
set -euo pipefail
unset CDPATH
export LC_ALL=C
umask 077
fail() { printf '%s\n' "$1" >&2; exit 2; }
source "$(dirname "$0")/owners.sh"
usage() { fail 'Usage: ./hum account list FILE | id USER FILE | {add|rotate} USER FILE [--roles ROLE[,ROLE...]] | roles USER FILE --roles ROLE[,ROLE...] | remove USER FILE'; }
valid_user() { [[ $1 =~ ^[a-zA-Z0-9_.@+-]{1,128}$ ]]; }
valid_roles() {
    [[ $1 = - ]] && return 0
    local role seen=, parts
    [[ $1 =~ ^[a-zA-Z0-9_-]{1,48}(,[a-zA-Z0-9_-]{1,48}){0,15}$ ]] || return 1
    IFS=, read -r -a parts <<< "$1"
    for role in "${parts[@]}"; do
        [[ $role != - && $seen != *,$role,* ]] || return 1
        seen+="$role,"
    done
}
mode=${1:-}; user='' roles=-
case $mode in
    list) [[ $# = 2 ]] || usage; file=$2 ;;
    id|add|rotate|roles|remove)
        [[ $# = 3 || ( $# = 5 && $4 = --roles && $mode != remove && $mode != id ) ]] || usage
        [[ $mode != roles || $# = 5 ]] || usage
        user=$2 file=$3 roles=${5--}
        valid_user "$user" && valid_roles "$roles" || fail 'Invalid user or role list. Use - for no roles.' ;;
    *) usage ;;
esac
[[ $file = /* && $file != */ && $file != *$'\n'* && $file != *$'\r'* ]] || fail 'Expected an absolute file path.'
cd -P -- "${file%/*}/" || fail 'Expected an existing private directory.'
file=./${file##*/}
case $PWD/${file#./} in *[,:\"]*|*$'\n'*|*$'\r'*) fail 'Unsupported account file path.' ;; esac
metadata() {
    if [[ $OSTYPE = darwin* ]]; then
        local acl
        acl=$(/bin/ls -ldne "$1") || return 1
        [[ $acl != *$'\n'* ]] || return 1
        stat -f '%u:%Lp:%l:%z' "$1"
    else stat -c '%u:%a:%h:%s' -- "$1"; fi
}
[[ $(metadata .) = "$UID:700:"* ]] || fail 'Use a private, caller-owned 0700 directory.'
lock=$file.lock
busy() { fail 'Account file is busy. Inspect its .lock directory before removing an abandoned lock.'; }
if ! mkdir "$lock" 2>/dev/null; then
    # Recover a terminated writer only in the same host and PID namespace.
    # Renaming its unique owner marker elects exactly one recovery process.
    [[ -d $lock && ! -L $lock ]] || busy
    owners=("$lock"/owner-*)
    pid=${owners[0]##*-}
    [[ ${#owners[@]} = 1 && $pid =~ ^[1-9][0-9]*$ ]] || busy
    if kill -0 "$pid" 2>/dev/null; then busy; fi
    mv -- "${owners[0]}" "$lock/owner-$$" 2>/dev/null || busy
else
    : > "$lock/owner-$$"
fi
trap 'rm -f -- "$lock/old" "$lock/new" "$lock/owner-$$"; rmdir -- "$lock"' EXIT
trap 'exit 130' INT; trap 'exit 143' TERM
invalid() { fail 'Invalid account file. Expected a private, caller-owned 0400 or 0600 native key file.'; }
original=false found=false count=0 seen=' '
: > "$lock/old"; : > "$lock/new"
if [[ -e $file || -L $file ]]; then
    [[ -f $file && ! -L $file ]] || invalid
    meta=$(metadata "$file") || invalid
    [[ $meta =~ ^$UID:(400|600):1:([0-9]+)$ ]] && (( BASH_REMATCH[2] <= 16384 )) || invalid
    original=true
    while IFS=' ' read -r name claims key extra; do
        valid_user "$name" && valid_roles "$claims" && [[ -z $extra && $key =~ ^[a-f0-9]{64}$ && $seen != *" $key "* ]] || invalid
        seen+="$key "
        printf '%s %s %s\n' "$name" "$claims" "$key" >> "$lock/old"
        if [[ $name = "$user" ]]; then
            if [[ $mode = rotate || $mode = id ]]; then
                [[ $found = false ]] || fail 'Expected one key for this account; distinct owners cannot be merged.'
                account_owner "$file" "$name" "$key" || fail 'Cannot resolve the native account ID.'
                if [[ $# = 3 ]]; then roles=$claims; fi
            fi
            found=true
            if [[ $mode = remove || $mode = rotate ]]; then continue; fi
            if [[ $mode = roles ]]; then claims=$roles; fi
        fi
        printf '%s %s %s\n' "$name" "$claims" "$key" >> "$lock/new"
        count=$((count + 1))
    done < "$file"
    # Reject malformed whitespace, embedded NULs and an unterminated last row.
    cmp -s "$lock/old" "$file" || invalid
elif [[ $mode != add ]]; then fail 'No such account file.'; fi
case $mode in
    list) awk '{print $1, $2}' "$lock/old"; exit ;;
    add) [[ $found = false ]] || fail 'User already exists. Use rotate to replace their keys.' ;;
    *) [[ $found = true ]] || fail 'Unknown user.' ;;
esac
if [[ $mode = id ]]; then printf '%s\n' "$owner"; exit; fi
if [[ $mode = add || $mode = rotate ]]; then
    key=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    [[ $key =~ ^[0-9a-f]{64}$ && $seen != *" $key "* ]] || fail 'Could not generate a new random key.'
    printf '%s %s %s\n' "$user" "$roles" "$key" >> "$lock/new"
    count=$((count + 1))
fi
(( count > 0 )) || fail 'Cannot remove the last account. Rotate its key or add a replacement first.'
(( count <= 64 && $(wc -c < "$lock/new") <= 16384 )) || fail 'The updated file would exceed the native key limits.'
if [[ $original = true ]]; then
    [[ ! -L $file && -f $file ]] && cmp -s "$lock/old" "$file" || fail 'The account file changed during this operation.'
    if [[ $mode = rotate ]]; then
        # Publish an immutable binding first. An interrupted edit leaves the
        # existing key intact; a stray binding cannot authorize any request.
        next=$(account_fingerprint "$user" "$key") || fail 'Cannot fingerprint the replacement key.'
        (set -C; printf '%s' "$owner" > "$file.$next.owner") || fail 'Cannot persist the account ID.'
    fi
    mv -f -- "$lock/new" "$file"
else
    mv -n -- "$lock/new" "$file"
    [[ ! -e $lock/new ]] || fail 'Account file was created concurrently.'
fi
if [[ $mode = add || $mode = rotate ]]; then printf '%s\n' "$key"; fi
printf '%s\n' 'Restart the native listener to load the changed account file.' >&2
