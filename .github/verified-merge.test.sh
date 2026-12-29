#!/usr/bin/env bash
# Exercise the decision with GitHub's response shapes, without network access.
set -euo pipefail
export GITHUB_REPOSITORY=org/hum GITHUB_EVENT_NAME=push GITHUB_REF=refs/heads/main
export BASE=1111111111111111111111111111111111111111
export GITHUB_SHA=2222222222222222222222222222222222222222
export head=3333333333333333333333333333333333333333
export merge=4444444444444444444444444444444444444444
export tree=5555555555555555555555555555555555555555

# The Actions run is attached to the head, not the synthetic commit. After a
# squash merge, pull_requests on the workflow run can be empty.
gh() {
    case "$2" in
        "repos/org/hum/commits/$GITHUB_SHA/pulls?per_page=2")
            jq -n '[{number:7, merged_at:"2026-01-01T12:00:00Z", merge_commit_sha:env.GITHUB_SHA,
                base:{ref:"main",sha:env.BASE,repo:{full_name:"org/hum"}},
                head:{sha:env.head,repo:{full_name:"org/hum"}}}]' | jq "$pull_filter" ;;
        "repos/org/hum/actions/workflows/pages.yml/runs?event=pull_request&head_sha=$head&per_page=1")
            jq -n '{workflow_runs:[{id:42,event:"pull_request",path:".github/workflows/pages.yml",
                head_repository:{full_name:"org/hum"},head_sha:env.head,pull_requests:[],
                run_attempt:2,status:"completed",conclusion:"success",updated_at:"2026-01-01T11:59:00Z"}]}' | jq "$run_filter" ;;
        repos/org/hum/actions/runs/42/attempts/2/jobs)
            jq -n --arg merge "$merge" '{total_count:10, jobs:[
                {name:"scope",conclusion:"success",steps:[{name:("Select checks for refs/pull/7/merge at " + $merge),conclusion:"success"}]},
                ("board","build","platform","starters","models","runtime","apps" | {name:.,conclusion:"success"}),
                ("guide","deploy" | {name:.,conclusion:"skipped"})
            ]}' | jq "$jobs_filter" ;;
        "repos/org/hum/git/commits/$merge")
            jq -n '{sha:env.merge,parents:[{sha:env.BASE},{sha:env.head}],tree:{sha:env.tree}}' | jq "$commit_filter"
            return "$api_status" ;;
        *) return 1 ;;
    esac
}
export -f gh
export pull_filter=. run_filter=. jobs_filter=. commit_filter=. api_status=0
verified() { bash .github/verified-merge.sh "$tree" "${suite:-full}"; }
must_refuse() {
    if verified; then echo "Unexpectedly trusted $1" >&2; exit 1; fi
}
verified
distribution='(.jobs[] | select(.name=="board" or .name=="runtime" or .name=="apps")).conclusion="skipped"'
suite=distribution jobs_filter="$distribution" verified
jobs_filter="$distribution" must_refuse 'distribution run for a framework change'
suite=distribution jobs_filter="$distribution | .jobs[4].conclusion=\"skipped\"" must_refuse 'missing starter coverage'
suite=distribution jobs_filter="$distribution | .jobs[6].conclusion=\"failure\"" must_refuse 'failed extra check'
suite=unknown must_refuse 'unrecognized scope'
GITHUB_EVENT_NAME=workflow_dispatch must_refuse 'manual run'
GITHUB_EVENT_NAME=pull_request must_refuse 'PR run'
GITHUB_REF=refs/heads/other must_refuse 'non-main push'
pull_filter='[]' must_refuse 'direct push'
pull_filter='. + .' must_refuse 'ambiguous merge'
pull_filter='.[0].head.repo.full_name="fork/hum"' must_refuse 'fork'
pull_filter='.[0].merge_commit_sha="other"' must_refuse 'another merge'
pull_filter='.[0].base.sha="old"' must_refuse 'outdated PR'
run_filter='.workflow_runs[0].head_sha="other"' must_refuse 'another workflow revision'
run_filter='.workflow_runs[0].conclusion="cancelled"' must_refuse 'cancelled run'
run_filter='.workflow_runs[0].updated_at="2026-01-02T12:00:00Z"' must_refuse 'post-merge rerun'
jobs_filter='.jobs[1].conclusion="skipped"' must_refuse 'incomplete suite'
jobs_filter='.jobs[3].conclusion="failure"' must_refuse 'failed platform'
jobs_filter='.jobs[4].conclusion="failure"' must_refuse 'failed starters'
jobs_filter='.jobs[5].conclusion="skipped"' must_refuse 'skipped models'
jobs_filter='del(.jobs[5]) | .total_count -= 1' must_refuse 'old run without models'
jobs_filter='.jobs[5].name="starters"' must_refuse 'duplicate starters instead of models'
jobs_filter='.jobs[6].conclusion="skipped"' must_refuse 'skipped runtime and database tests'
jobs_filter='del(.jobs[6]) | .total_count -= 1' must_refuse 'old run without an independent runtime job'
jobs_filter='del(.jobs[7]) | .total_count -= 1' must_refuse 'old run without a separate application build'
jobs_filter='.jobs[7].conclusion="skipped"' must_refuse 'missing application and library checks'
jobs_filter='.jobs[7].conclusion="failure"' must_refuse 'failed application build'
jobs_filter='.jobs[2].conclusion="skipped"' must_refuse 'missing download build'
suite=distribution jobs_filter="$distribution | .jobs[2].conclusion=\"skipped\"" must_refuse 'missing distribution binaries'
jobs_filter='.total_count += 1' must_refuse 'incomplete metadata'
jobs_filter='.jobs[0].steps=[]' must_refuse 'missing merge evidence'
jobs_filter='.jobs[0].steps[0].name |= sub("/7/";"/9/")' must_refuse 'another PR at the same head'
commit_filter='.parents[0].sha="other"' must_refuse 'different tested base'
commit_filter='.parents[1].sha="other"' must_refuse 'different tested head'
commit_filter='.tree.sha="other"' must_refuse 'different published files'
api_status=1 must_refuse 'failed metadata request'
echo 'Verified merge guards passed.'
