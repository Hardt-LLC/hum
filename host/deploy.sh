#!/usr/bin/env bash
# Called by ./hum from the project root. Avoid interpolating a project .env
# or printing the rendered Compose model (it may contain credentials).
set -euo pipefail
fail() { printf '%s\n' "$1" >&2; exit 2; }
usage() { fail 'Usage: ./hum deploy IMAGE [--keys|--identity] [--rollback-from CURRENT_IMAGE_ID] [--apply]'; }
full_id() { [[ $1 =~ ^sha256:[0-9a-f]{64}$ ]]; }
[[ $# -ge 1 && $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$ ]] || usage
export HUM_IMAGE=$1
shift
apply=false
overlay=''
from=''
while (( $# )); do
    case $1 in
        --keys|--identity) [[ -z $overlay ]] || usage; overlay=${1#--} ;;
        --apply) [[ $apply = false ]] || usage; apply=true ;;
        --rollback-from)
            [[ $# -ge 2 && -z $from ]] || usage
            from=$2; shift
            full_id "$from" && full_id "$HUM_IMAGE" || fail 'Rollback requires a full image ID (sha256: plus 64 lowercase hex digits) for both images.' ;;
        *) usage ;;
    esac
    shift
done
[[ ${HUM_SECRETS_DIR:-} = /* && -d $HUM_SECRETS_DIR ]] || fail 'Set HUM_SECRETS_DIR to an absolute private directory.'
files=(proxy users)
compose=(docker compose --env-file /dev/null -f deploy/compose.yaml)
if [[ -n $overlay ]]; then
    compose+=(-f "deploy/$overlay.yaml")
    if [[ $overlay = keys ]]; then files+=(keys); else files+=(identity.json); fi
fi
shared=("${compose[@]}")
if [[ -n ${HUM_MIGRATIONS_COMPAT+x} ]]; then
    [[ $HUM_MIGRATIONS_COMPAT = "$HUM_SECRETS_DIR/migrations.json" ]] || fail 'For deploy, set HUM_MIGRATIONS_COMPAT to $HUM_SECRETS_DIR/migrations.json.'
    compose+=(-f deploy/compat.yaml)
    files+=(migrations.json)
fi
for file in "${files[@]}"; do
    path=$HUM_SECRETS_DIR/$file
    [[ -f $path && ! -L $path && -s $path && -r $path ]] || fail "Expected a readable, nonempty regular secret: $file"
done
if [[ -n ${HUM_AUTH_MODE+x} ]]; then
    [[ $HUM_AUTH_MODE = local-oidc && $overlay = identity && -n ${HUM_ACCOUNTS:-} ]] || fail 'HUM_AUTH_MODE=local-oidc requires --identity and HUM_ACCOUNTS.'
elif [[ -n ${HUM_ACCOUNTS+x} ]]; then
    [[ -n $HUM_ACCOUNTS && -z $overlay ]] || fail 'Use HUM_ACCOUNTS alone or with --identity and HUM_AUTH_MODE=local-oidc.'
fi
"${compose[@]}" config --quiet
# Match the release Dockerfile's exec-form probe, not HEALTHCHECK NONE,
# a liveness endpoint, or a shell command that only mentions /readyz.
probe="fetch('http://127.0.0.1:4317/readyz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
candidate=$(docker image inspect -f '{{.Id}}' "$HUM_IMAGE")
full_id "$candidate" || fail 'Could not resolve the local candidate image ID.'
[[ -z $from || $candidate = "$HUM_IMAGE" ]] || fail 'The local image does not match the requested previous image ID.'
test_cmd=$(docker image inspect -f '{{with .Config.Healthcheck}}{{if eq (len .Test) 4}}{{range .Test}}{{println .}}{{end}}{{end}}{{end}}' "$candidate")
[[ $test_cmd = $'CMD\nnode\n-e\n'"$probe" ]] || fail 'Use a local Hum release with the standard readiness health check.'
current=$("${compose[@]}" ps --all --quiet app)
previous=''
recorded=''
if [[ -n $current ]]; then
    # Include stopped releases. Never silently drop a second factor when a
    # subsequent invocation accidentally omits the matching overlay.
    mounts=$(docker container inspect -f '{{range .Mounts}}{{println .Destination}}{{end}}' "$current")
    # Never print selected values: the database URL may contain credentials.
    database=/var/lib/hum/app.sqlite
    settings=$(docker container inspect -f '{{range .Config.Env}}{{$k := index (split . "=") 0}}{{if or (eq $k "HUM_ACCOUNTS") (eq $k "HUM_AUTH_MODE") (eq $k "HUM_MAIL_DIR") (eq $k "HUM_DATABASE")}}{{println .}}{{end}}{{end}}' "$current")
    while IFS= read -r setting; do
        case $setting in
            HUM_ACCOUNTS=*) [[ $setting = "HUM_ACCOUNTS=${HUM_ACCOUNTS-}" && -n ${HUM_ACCOUNTS:-} ]] || fail 'Preserve the existing HUM_ACCOUNTS path. Review authentication changes separately.' ;;
            HUM_AUTH_MODE=*) [[ $setting = "HUM_AUTH_MODE=${HUM_AUTH_MODE-}" && -n ${HUM_AUTH_MODE:-} ]] || fail 'Preserve the existing HUM_AUTH_MODE. Review authentication changes separately.' ;;
            HUM_MAIL_DIR=*) [[ $setting = "HUM_MAIL_DIR=${HUM_MAIL_DIR-}" && -n ${HUM_MAIL_DIR:-} ]] || fail 'Preserve the existing HUM_MAIL_DIR. Review email verification changes separately.' ;;
            HUM_DATABASE=*) database=${setting#*=} ;;
        esac
    done <<<"$settings"
    [[ $database = "${HUM_DATABASE-/var/lib/hum/app.sqlite}" ]] || fail 'Preserve the existing HUM_DATABASE configuration. Review storage changes separately.'
    for name in keys identity; do
        if grep -Fxq "/run/secrets/hum_$name" <<<"$mounts" && [[ $overlay != "$name" ]]; then
            fail "The existing app requires --$name. Review authentication changes separately."
        fi
    done
    previous=$(docker container inspect -f '{{.Image}}' "$current")
    full_id "$previous" || fail 'Expected exactly one existing app.'
    recorded=$(docker container inspect -f '{{index .Config.Labels "org.hum.previous-image"}}' "$current")
    printf 'Previous app image: %s\n' "$previous"
fi
# Rollback keeps the current deployment settings but restores the predecessor's
# migration approval. Never store the rendered model or an individual secret hash.
if command -v sha256sum >/dev/null; then digest=(sha256sum); else digest=(shasum -a 256); fi
fingerprint() {
    local scope=$1 file path sum
    shift
    sum=$({
        HUM_IMAGE=hum-model:local "$@" config --format json || exit 1
        for file in "${files[@]}"; do
            if [[ $scope = shared && $file = migrations.json ]]; then continue; fi
            path=$HUM_SECRETS_DIR/$file
            # Local Compose secrets preserve host ownership and mode on the bind mount.
            if [[ $OSTYPE = darwin* ]]; then stat -f '%u:%g:%Lp' "$path" || exit 1
            else stat -c '%u:%g:%a' -- "$path" || exit 1; fi
            "${digest[@]}" < "$path" || exit 1
        done
    } | "${digest[@]}") || return 1
    sum=${sum%% *}
    [[ $sum =~ ^[0-9a-f]{64}$ ]] || fail 'Could not fingerprint the Compose configuration.'
    printf '%s' "$sum"
}
model=$(fingerprint shared "${shared[@]}")
approval=strict
if [[ -n ${HUM_MIGRATIONS_COMPAT+x} ]]; then approval=$(fingerprint approved "${compose[@]}"); fi
if [[ -n $from ]]; then
    [[ $previous = "$from" ]] || fail 'The current image does not match --rollback-from.'
    [[ $candidate = "$recorded" && $candidate != "$previous" ]] || fail 'The app has no matching recorded previous image.'
    saved=$(docker container inspect -f '{{index .Config.Labels "org.hum.deployment-model"}}' "$current")
    [[ $saved = "$model" ]] || fail 'The deployment configuration or secret files changed; review settings and credentials separately.'
    required=$(docker container inspect -f '{{index .Config.Labels "org.hum.previous-approval"}}' "$current")
    [[ $required = "$approval" ]] || fail 'Supply the recorded migration approval for the previous image, including its original file contents, owner and mode.'
    proxy=$("${compose[@]}" ps --status running --quiet proxy)
    [[ -n $proxy ]] || echo 'The private proxy is not running. App-only rollback leaves it stopped; restore it separately.'
    echo 'Rollback preflight: app image only. Confirm schema compatibility or restore your verified backup separately.'
fi
printf 'Project: %s\nCandidate: %s\nOverlay: %s\n' "${COMPOSE_PROJECT_NAME:-hum}" "$candidate" "${overlay:-none}"
if [[ $apply = false ]]; then
    echo 'Preview only. Back up persistent data and review migrations before repeating with --apply.'
    exit 0
fi
# Record the predecessor on the new container (including an unhealthy replacement).
# Re-applying an identical image must not overwrite the last distinct predecessor.
previous_approval=strict
if [[ $previous = "$candidate" ]]; then
    previous=''; if full_id "$recorded"; then previous=$recorded; fi
    previous_approval=$(docker container inspect -f '{{index .Config.Labels "org.hum.previous-approval"}}' "$current")
elif [[ -n $current ]] && grep -Fxq /run/secrets/hum_migrations <<<"$mounts"; then
    previous_approval=$(docker container inspect -f '{{index .Config.Labels "org.hum.migration-approval"}}' "$current")
    [[ $previous_approval =~ ^[0-9a-f]{64}$ ]] || previous_approval=unknown
fi
# An unmanaged predecessor cannot supply an approval. Do not interpolate arbitrary labels.
[[ $previous_approval = strict || $previous_approval =~ ^[0-9a-f]{64}$ ]] || previous_approval=unknown
metadata="services:
  app:
    labels:
      org.hum.previous-image: '$previous'
      org.hum.previous-approval: '$previous_approval'
      org.hum.migration-approval: '$approval'
      org.hum.deployment-model: '$model'"
# A tag moving after inspection must not select what Compose actually starts.
export HUM_IMAGE=$candidate
up=(up -d --no-build --pull never --force-recreate --wait --wait-timeout 90)
if [[ -n $from ]]; then
    up+=(--no-deps app)
else
    "${compose[@]}" pull --policy missing proxy
fi
[[ $("${compose[@]}" ps --all --quiet app) = "$current" ]] || fail 'The app changed during preflight. Run a fresh preview.'
if ! "${compose[@]}" -f - "${up[@]}" <<<"$metadata"; then
    echo 'Deployment not confirmed. Inspect app and proxy status; check database compatibility before rollback.' >&2
    exit 1
fi
id=$("${compose[@]}" ps --quiet app)
actual=$(docker container inspect -f '{{.Image}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id")
[[ $actual = "$candidate healthy" ]] || fail 'The healthy app does not match the candidate. Check the deployment.'
echo 'App ready. Verify HTTPS and login through the private proxy.'
