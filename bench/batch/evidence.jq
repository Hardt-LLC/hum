# jq -es --arg mode run -f bench/batch/evidence.jq batch-bench.jsonl
# Validate completeness and accounting, not which method or pool wins.
def positive: type == "number" and . > 0;
def count: type == "number" and . >= 0 and floor == .;
def metrics($n; $seconds):
  .requests == $n and .seconds == $seconds and
  all(.seconds,.requests_per_second,.p50_us,.p95_us,.p99_us; positive) and
  (.pool_wait_p95_us | count) and .p50_us <= .p95_us and .p95_us <= .p99_us and
  ((.requests_per_second * .seconds / $n) as $ratio | $ratio >= 0.999999999 and $ratio <= 1.000000001);
def rotation($rounds):
  . as $trials |
  ([.[] | [.round,.pool,.method]] | sort) ==
    ([range(1;$rounds+1) as $r | ["elastic","fixed","strict"][] as $p | ["execute","execute_batch"][] | [$r,$p,.]]) and
  all(range(length); . as $i | $trials[$i] | .round == 1 + ($i / 6 | floor) and .position == 1 + $i % 6) and
  ($rounds == 1 or (
    ([.[] | [.position,.pool,.method]] | unique | length) == 36 and
    ([range(1;length) | select(. % 6 != 0) as $i | [$trials[$i-1],$trials[$i]] | map([.pool,.method])] | unique | length) == 30));

"four-counter-updates" as $write | "mixed-read-write" as $mixed |
(if $mode == "run" then [6,8,64,64,1024] else [1,4,4,16,16] end) as [$rounds,$clients,$warm,$mixedwarm,$n] |
{($write):{clients:$clients,warmup_requests:$warm,measured_requests:$n},
 ($mixed):{clients:(2*$clients),warmup_requests:$mixedwarm,measured_requests:$n}} as $loads |
{strict:{writer:1,reader:3,flex:0},elastic:{writer:1,reader:1,flex:2},fixed:{writer:3,reader:1,flex:0}} as $pools |
.[0] as $env | .[1:-1] as $trials | (6*$rounds) as $half |
($mode == "run" or $mode == "smoke") and
($env | .type == "environment" and .benchmark == "native-batch" and .profile == $mode and
  .rounds == $rounds and .workloads == $loads and .trials == 2*$half and .workers == 8 and .pool_sessions == $pools and
  .lane_stride == 2048 and .mutations_per_write == 4 and
  (.database | .listen_addresses == "" and .fsync == "on" and .synchronous_commit == "on" and .full_page_writes == "on") and
  all(.app_sha256,.driver_sha256,.http_client_sha256; type == "string" and test("^[0-9a-f]{64}$")) and
  ($mode == "smoke" or [.platform,.server_cpu,.client_cpu,.postgres_cpu] == ["linux/x64",0,1,1])) and
($trials[:$half] | all(.[]; .workload == $write) and rotation($rounds)) and
($trials[$half:] | all(.[]; .workload == $mixed) and rotation($rounds)) and
all($trials[]; . as $t | $loads[.workload] as $load | $pools[.pool] as $p |
  (if .workload == $mixed then $n/2 else 0 end) as $reads |
  .type == "trial" and .profile == $mode and .rollback_verified == true and
  .clients == $load.clients and .warmup_requests == $load.warmup_requests and .measured_requests == $n and
  .verified_rows == (.clients * $env.lane_stride) and .session_counts == $p and
  .blocked.write_first == {writers:($p.writer+$p.flex),readers:$p.reader} and
  .blocked.read_first == (if $p.flex > 0 then {writers:$p.writer,readers:($p.reader+$p.flex)} else null end) and
  .database_transport == "unix" and .write_isolation == "serializable" and .mutations_per_write == 4 and
  [.measured_reads,.measured_writes,.measured_mutations] == [$reads,($n-$reads),(4*($n-$reads))] and
  metrics($n; $t.seconds) and (.operations.write | metrics(($n-$reads); $t.seconds)) and
  (if $reads > 0 then (.operations | keys) == ["read","write"] and (.operations.read | metrics($reads; $t.seconds)) and
       (.read_snapshots | all(.before,.after; count) and .before + .after == $reads)
   else (.operations | keys) == ["write"] and .read_snapshots == null end)) and
(.[-1] | .type == "pass" and .benchmark == "native-batch" and .profile == $mode and .rounds == $rounds and
  .trials == 2*$half and .measured_requests == .trials*$n and .measured_reads == $half*$n/2 and
  .measured_writes == .measured_requests-.measured_reads and .measured_mutations == 4*.measured_writes and
  .rollback_checks == .trials and .state_checks == 2*.trials and .budget_checks == 2*.trials)
