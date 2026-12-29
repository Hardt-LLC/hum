#!/usr/bin/env bash
# Only consume GitHub metadata. Never download artifacts, logs or caches from a PR.
# A missing record, failed request or ambiguous answer means run the full suite.
set -euo pipefail
[[ $GITHUB_EVENT_NAME == push && $GITHUB_REF == refs/heads/main && $1 =~ ^[0-9a-f]{40}$ ]] || exit 1
repo="repos/$GITHUB_REPOSITORY"
case $2 in
    full) required='["apps","board","build","models","platform","runtime","scope","starters"]' ;;
    distribution) required='["build","models","platform","scope","starters"]' ;;
    *) exit 1 ;;
esac

# GitHub drops the PR association from completed runs after a squash merge.
pull=$(gh api "$repo/commits/$GITHUB_SHA/pulls?per_page=2" | jq -er '
    select(length == 1) | .[0] |
    select(.merged_at and .merge_commit_sha == env.GITHUB_SHA and .base.sha == env.BASE and
           .base.ref == "main" and .base.repo.full_name == env.GITHUB_REPOSITORY and
           .head.repo.full_name == env.GITHUB_REPOSITORY) |
    [.number, .head.sha, .merged_at] | @tsv')
read -r number head_sha merged_at <<< "$pull"
[[ $number =~ ^[1-9][0-9]*$ && $head_sha =~ ^[0-9a-f]{40}$ ]] || exit 1

# Don't look past a newer failed or pending check to find an older success.
run=$(gh api "$repo/actions/workflows/pages.yml/runs?event=pull_request&head_sha=$head_sha&per_page=1" |
    jq -er --arg head "$head_sha" --arg merged "$merged_at" '
    .workflow_runs[0] |
    select(.event == "pull_request" and .path == ".github/workflows/pages.yml" and
           .head_repository.full_name == env.GITHUB_REPOSITORY and .head_sha == $head and
           .status == "completed" and .conclusion == "success" and
           (.updated_at | fromdateiso8601) <= ($merged | fromdateiso8601)) |
    [.id, .run_attempt] | @tsv')
read -r id attempt <<< "$run"
[[ $id =~ ^[1-9][0-9]*$ && $attempt =~ ^[1-9][0-9]*$ ]] || exit 1

# The run's head_sha identifies the branch tip. The scope step records the
# synthetic merge that checkout actually tested, including the base at the time.
tested=$(gh api "$repo/actions/runs/$id/attempts/$attempt/jobs" | jq -er --arg pr "$number" --argjson required "$required" '
    select(.total_count == (.jobs | length)) | .jobs |
    select(all(.[]; .conclusion == "success" or .conclusion == "skipped")) |
    select([.[] | select(.conclusion == "success") | .name] | sort == $required) |
    .[] | select(.name == "scope") | .steps[] | select(.conclusion == "success") |
    .name | capture("^Select checks for refs/pull/\($pr)/merge at (?<sha>[0-9a-f]{40})$").sha')
[[ $tested =~ ^[0-9a-f]{40}$ ]] || exit 1
gh api "$repo/git/commits/$tested" | jq -e --arg sha "$tested" --arg head "$head_sha" --arg tree "$1" '
    .sha == $sha and [.parents[].sha] == [env.BASE, $head] and .tree.sha == $tree' > /dev/null
printf 'Verified PR #%s, run %s attempt %s, tree %s. Rebuilding Pages from main.\n' "$number" "$id" "$attempt" "$1"
