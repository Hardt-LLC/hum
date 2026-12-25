#!/usr/bin/env bash
# Use the ordinary validated client in a fresh namespace for every trial.
set -euo pipefail
cd "$(dirname "$0")/../.."
case ${1:-} in
  smoke) pairs=1; workers=2; warmup=32; requests=256 ;;
  measure|control) pairs=6; workers=8; warmup=4096; requests=32768 ;;
  *) echo 'Usage: bash bench/http/paired.sh {smoke|measure|control}' >&2; exit 2 ;;
esac
prior=${HUM_BENCH_BASELINE:?Set the absolute path of the checkout pinned in bench/service/baseline}
revision=$(<bench/service/baseline)
[[ $prior = /* && $(git -C "$prior" rev-parse HEAD) = "$revision" ]]
for file in examples/native/{BUILD.bazel,src/main.rt}; do
  git -C "$prior" show "$revision:$file" | cmp - "$prior/$file"
  cmp "$prior/$file" "$file"
done
bin=.hum/bin/examples/native/native
hash() { shasum -a 256 "$1/$bin" | cut -d' ' -f1; }
before=$(hash "$prior"); after=$(hash .)
if [[ $1 == control ]]; then
  # Two fresh launches of the candidate, not relabelled comparison samples.
  prior=.
  before=$after
  revision=$(git rev-parse HEAD)
fi
raw=$(mktemp)
trap 'rm -f -- "$raw"' EXIT
for ((round=1; round<=pairs; round++)); do
  order=("$prior" .)
  if ((round % 2 == 0)); then order=(. "$prior"); fi
  for root in "${order[@]}"; do
    HUM_BENCH_NATIVE="$root/$bin" bench/http/bench.sh run -only hum -rounds 1 \
      -connections "$workers" -warmup "$warmup" -requests "$requests" >> "$raw"
  done
done
jq -ces --arg mode "$1" --arg revision "$revision" --arg before "$before" --arg after "$after" \
  --argjson pairs "$pairs" --argjson workers "$workers" --argjson warmup "$warmup" --argjson requests "$requests" '
  def settings: del(.utc, .sha256);
  def median: sort | (.[length / 2 - 1] + .[length / 2]) / 2;
  . as $raw | (.[0] | settings) as $env |
  if length != 4 * $pairs or $env.type != "environment" or $env.platform != "linux/amd64" or
    [$env.rounds,$env.workers,$env.warmup,$env.requests,$env.requests_per_socket] != [1,$workers,$warmup,$requests,64]
  then error("incomplete or unexpected HTTP load") else . end |
  [range(0; 2 * $pairs) as $i | $raw[2*$i] as $run | $raw[2*$i+1] |
    ($i % 4 == 0 or $i % 4 == 3) as $prior |
    if ($run | settings) != $env or $run.sha256.hum != (if $prior then $before else $after end) or
      .framework != "hum" or .round != 1 or .position != 1 or .requests != $requests or .connections != $requests / 64 or
      any(.seconds,.requests_per_second,.p50_us,.p95_us,.p99_us,.first_p95_us,.reuse_p95_us; type != "number" or . <= 0) or
      .p50_us > .p95_us or .p95_us > .p99_us or ((.requests_per_second * .seconds / .requests - 1) | fabs) > 1e-9
    then error("unmatched HTTP trial") else
      . + {utc:$run.utc, pair:(($i/2 | floor) + 1), position:($i%2 + 1), build:(if $prior then "prior" else "current" end)} | del(.round)
    end] as $trials |
  def change($field): [$trials | group_by(.pair)[] | sort_by(.build) | (.[0][$field] / .[1][$field] - 1) * 100] | median;
  ($env + {mode:$mode, pairs:$pairs, baseline:$revision, sha256:{prior:$before,current:$after}}), $trials[],
  (if $pairs == 1 then {type:"smoke"} else
     {type:(if $mode == "control" then "control" else "paired" end), rateChangePct:change("requests_per_second"),
      p95ChangePct:change("p95_us"), firstP95ChangePct:change("first_p95_us"), reuseP95ChangePct:change("reuse_p95_us")}
   end)
' "$raw"
