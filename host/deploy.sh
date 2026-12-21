#!/usr/bin/env bash
# Called by ./hum from the project root. Avoid interpolating a project .env
# or printing the rendered Compose model (it may contain credentials).
set -euo pipefail
fail() { printf '%s\n' "$1" >&2; exit 2; }
usage() { fail 'Usage: ./hum deploy IMAGE [--keys|--identity] [--apply]'; }
[[ $# -ge 1 && $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$ ]] || usage
export HUM_IMAGE=$1
shift
apply=false
overlay=''
for flag in "$@"; do
    case $flag in
        --keys|--identity) [[ -z $overlay ]] || usage; overlay=${flag#--} ;;
        --apply) [[ $apply = false ]] || usage; apply=true ;;
        *) usage ;;
    esac
done
[[ ${HUM_SECRETS_DIR:-} = /* && -d $HUM_SECRETS_DIR ]] || fail 'Set HUM_SECRETS_DIR to an absolute private directory.'
files=(proxy users)
compose=(docker compose --env-file /dev/null -f deploy/compose.yaml)
if [[ -n $overlay ]]; then
    compose+=(-f "deploy/$overlay.yaml")
    if [[ $overlay = keys ]]; then files+=(keys); else files+=(identity.json); fi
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
test_cmd=$(docker image inspect -f '{{with .Config.Healthcheck}}{{if eq (len .Test) 4}}{{range .Test}}{{println .}}{{end}}{{end}}{{end}}' "$candidate")
[[ $test_cmd = $'CMD\nnode\n-e\n'"$probe" ]] || fail 'Use a local Hum release with the standard readiness health check.'
current=$("${compose[@]}" ps --all --quiet app)
if [[ -n $current ]]; then
    # Include stopped releases. Never silently drop a second factor when a
    # subsequent invocation accidentally omits the matching overlay.
    mounts=$(docker container inspect -f '{{range .Mounts}}{{println .Destination}}{{end}}' "$current")
    # Select only the storage path and login mode. Never dump the environment
    # (which can also contain a database URL or a provider client secret).
    login=$(docker container inspect -f '{{range .Config.Env}}{{$k := index (split . "=") 0}}{{if or (eq $k "HUM_ACCOUNTS") (eq $k "HUM_AUTH_MODE")}}{{println .}}{{end}}{{end}}' "$current")
    while IFS= read -r setting; do
        case $setting in
            HUM_ACCOUNTS=*) [[ $setting = "HUM_ACCOUNTS=${HUM_ACCOUNTS-}" && -n ${HUM_ACCOUNTS:-} ]] || fail 'Preserve the existing HUM_ACCOUNTS path. Review authentication changes separately.' ;;
            HUM_AUTH_MODE=*) [[ $setting = "HUM_AUTH_MODE=${HUM_AUTH_MODE-}" && -n ${HUM_AUTH_MODE:-} ]] || fail 'Preserve the existing HUM_AUTH_MODE. Review authentication changes separately.' ;;
        esac
    done <<<"$login"
    for name in keys identity; do
        if grep -Fxq "/run/secrets/hum_$name" <<<"$mounts" && [[ $overlay != "$name" ]]; then
            fail "The existing app requires --$name. Review authentication changes separately."
        fi
    done
    docker container inspect -f 'Previous app image: {{.Image}}' "$current"
fi
printf 'Project: %s\nCandidate: %s\nOverlay: %s\n' "${COMPOSE_PROJECT_NAME:-hum}" "$candidate" "${overlay:-none}"
if [[ $apply = false ]]; then
    echo 'Preview only. Back up persistent data and review migrations before repeating with --apply.'
    exit 0
fi
# Only Caddy may be pulled. Always recreate to reload mounted credentials.
"${compose[@]}" pull --policy missing proxy
if ! "${compose[@]}" up -d --no-build --pull never --force-recreate --wait --wait-timeout 90; then
    echo 'Deployment not confirmed. Inspect app and proxy status; check database compatibility before rollback.' >&2
    exit 1
fi
id=$("${compose[@]}" ps --quiet app)
actual=$(docker container inspect -f '{{.Image}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id")
[[ $actual = "$candidate healthy" ]] || fail 'The healthy app does not match the candidate. Check the deployment.'
echo 'Candidate ready. Verify HTTPS and login through the private proxy.'
