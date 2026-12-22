#!/usr/bin/env bash
# run-g.test.sh — faux moteurs HTTP, faux docker et cgroups sous BENCH_CACHE.
set -uo pipefail
C=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$C/host-guard.sh" || exit 2
BENCH_CACHE=${BENCH_CACHE:-$(node "$C/../chemins.mjs" --cache)}
W=${W:-$BENCH_CACHE/campaign-v1/test-run-g}
RC=0
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
rm -rf "${W:?}"
mkdir -p "$W/bin"
trap 'if [ -n "${SERVER:-}" ]; then kill "$SERVER" 2>/dev/null || true; fi' EXIT

cat > "$W/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
set -eu
cmd=$1
last=${@: -1}
case "$cmd" in
  inspect)
    [ -f "$STATE/$last.id" ] || exit 1
    case "$3" in
      '{{.Id}}') cat "$STATE/$last.id" ;;
      '{{.State.Running}}') [ -f "$STATE/$last.running" ] && echo true || echo false ;;
      '{{.State.OOMKilled}} {{.RestartCount}}') echo "$(cat "$STATE/$last.oom") 0" ;;
      '{{json .Config.Env}}') cat "$STATE/$last.env" ;;
      *) exit 1 ;;
    esac ;;
  rm) rm -f "$STATE/$last.id" "$STATE/$last.running" ;;
  stop)
    printf 'stop %s\n' "$last" >> "$STATE/docker.log"
    rm -f "$STATE/$last.running" ;;
  run)
    for f in "$STATE"/*.running; do [ ! -e "$f" ] || exit 2; done
    args="$*"
    env=()
    for ((i=1; i < $#; i++)); do
      if [ "${!i}" = -e ]; then
        j=$((i + 1))
        env+=("${!j}")
      fi
    done
    while [ "$1" != --name ]; do shift; done
    name=$2
    n=$(wc -l < "$BENCH_OUT/cache-vidages.txt")
    [ "$n" -gt 0 ] && [ "$(cat "$BENCH_RUN/drop_caches.dry")" = 3 ] || exit 4
    label=$(tail -1 "$BENCH_OUT/cache-vidages.txt" | jq -r '.moment')
    printf 'start %s %s %s\n' "$name" "$label" "$args" >> "$STATE/docker.log"
    printf '%s-%s\n' "$name" "$n" > "$STATE/$name.id"
    dir=$CGROUP_ROOT/docker/$name-$n
    mkdir -p "$dir"
    echo 'usage_usec 0' > "$dir/cpu.stat"
    printf '8:0 wbytes=8192 rbytes=9000 rios=1\n253:0 rbytes=6000 dbytes=8192\n' > "$dir/io.stat"
    echo 321000 > "$dir/memory.peak"
    jq -nc '$ARGS.positional + ["SURCH_S3_CLIENT_DEFAULT_SECRET_KEY=ZZRUNGFIXTURESECRET"]' --args "${env[@]}" > "$STATE/$name.env"
    echo false > "$STATE/$name.oom"
    if [ "$FAKE_MODE:$label" = failures:cpu-P1-surch ]; then
      echo true > "$STATE/$name.oom"
    else
      : > "$STATE/$name.running"
    fi ;;
  *) exit 1 ;;
esac
DOCKER
printf '#!/usr/bin/env bash\nexit 0\n' > "$W/bin/sync"
chmod 755 "$W/bin/docker" "$W/bin/sync"

cat > "$W/engines.mjs" <<'NODE'
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';

const { STATE, CGROUP_ROOT, FAKE_MODE } = process.env;
const idleTimers = new Map();
const sequence = new Map();
const ports = [];
for (const engine of ['es', 'surch']) {
  const server = createServer(async (req, res) => {
    const id = readFileSync(join(STATE, `bench-${engine}.id`), 'utf8').trim();
    const path = join(CGROUP_ROOT, 'docker', id, 'cpu.stat');
    const increment = (us) => {
      const current = Number(readFileSync(path, 'utf8').split(' ')[1]);
      writeFileSync(`${path}.next`, `usage_usec ${current + us}\n`);
      renameSync(`${path}.next`, path);
    };
    if (req.url.startsWith('/_cluster/health')) {
      if (FAKE_MODE === 'failures' && id === 'bench-es-1') return res.end('{"status":"red"}');
      return res.end('{"status":"green"}');
    }
    if (req.url.endsWith('/_count')) {
      appendFileSync(join(STATE, 'requests.log'), `${id} count\n`);
      return res.end('{"count":10000}');
    }
    if (!req.url.endsWith('/_search?request_cache=false') || req.method !== 'POST') {
      appendFileSync(join(STATE, 'requests.log'), `${id} invalid_cache_policy\n`);
      res.statusCode = 404;
      return res.end();
    }
    clearInterval(idleTimers.get(id));
    let text = '';
    for await (const chunk of req) text += chunk;
    const code = JSON.parse(text).query.match.NOM.endsWith('FIRST') ? 'first' : 'second';
    appendFileSync(join(STATE, 'requests.log'), `${id} ${code}\n`);
    const n = (sequence.get(id) ?? 0) + 1;
    sequence.set(id, n);
    const shouldStall = code === 'second' && n > 6 && (FAKE_MODE === 'budget' || FAKE_MODE === 'timeout');
    if (shouldStall) return;
    setTimeout(() => {
      increment(engine === 'es' ? 1000000 : 2000000);
      const io = join(CGROUP_ROOT, 'docker', id, 'io.stat');
      writeFileSync(`${io}.next`, `8:0 wbytes=${8192 * n} rbytes=${9000 + n * (n + 1) * 256} rios=${n}\n253:0 rbytes=${6000 + n * 1024} dbytes=8192\n`);
      renameSync(`${io}.next`, io);
      if (n === 3) idleTimers.set(id, setInterval(() => increment(20000), 50));
      res.end(JSON.stringify({ took: 39, hits: { total: { value: code === 'second' && engine === 'surch' ? 2 : 1, relation: 'eq' },
        hits: [{ _id: 'ZZRUNGFIXTUREFIRST' }] } }));
    }, 42);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  ports.push(server.address().port);
}
writeFileSync(join(STATE, 'ports'), ports.join(' ') + '\n');
NODE

( umask 077; cat > "$W/bodies.ndjson" <<'BODIES'
{"kind":"median","family":"GET /search","share":0.75,"i":1,"body":{"query":{"match":{"NOM":"ZZRUNGFIXTUREFIRST"}}},"extra":"ZZRUNGFIXTUREFIRST"}
{"kind":"slow","i":1,"body":{"query":{"match":{"NOM":"ZZRUNGFIXTURESECOND"}}}}
{"kind":"median","family":"GET /search","share":0.75,"i":2,"body":{"query":{"match":{"NOM":"ZZRUNGFIXTUREFIRST"}}}}
BODIES
)

export PATH="$W/bin:$PATH"
export BENCH_IN=$W/in G_BODIES_FILE=$W/bodies.ndjson EXPECT_COUNT=10000 DROP_CACHES_DRY=1 G_IDLE_S=1 T_READY=5
mkdir -p "$BENCH_IN"
export BENCH_OUT=$W/dry/out BENCH_RUN=$W/dry/run
bash "$C/run-g.sh" --dry-run > "$W/dry.log" 2>&1 \
  && jq -se '[.[] | .phase | select(startswith("cpu-"))] == ["cpu-P1-es","cpu-P1-surch","cpu-P2-es","cpu-P2-surch","cpu-P3-surch","cpu-P1t-surch"]' "$BENCH_OUT/dry-run.txt" >/dev/null \
  && [ ! -e "$BENCH_OUT/g-cpu.jsonl" ] && ok "plan : six conteneurs, P3 et P1t réservés à surch" || fail "--dry-run"
if G_ES_ENVELOPES='P1:1:4g:5g' bash "$C/run-g.sh" --dry-run > "$W/invalid.log" 2>&1; then fail "tas invalide accepté"; else ok "enveloppe invalide refusée"; fi

run_case() {
  local mode=$1
  export STATE=$W/$mode BENCH_OUT=$W/$mode/out BENCH_RUN=$W/$mode/run CGROUP_ROOT=$W/$mode/cgroup FAKE_MODE=$mode
  mkdir -p "$STATE" "$CGROUP_ROOT"
  node "$W/engines.mjs" > "$STATE/server.log" 2>&1 &
  SERVER=$!
  for _ in $(seq 1 100); do [ -s "$STATE/ports" ] && break; sleep 0.05; done
  read -r ES_PORT SURCH_PORT < "$STATE/ports" || return 1
  export ES_PORT SURCH_PORT
  RUN_G_AS_LIB=1 timeout 90 bash -c 'set -e; . "$1" --local; init_outputs; write_surch_env; g_cpu' _ "$C/run-g.sh" > "$STATE/runner.log" 2>&1
  local rc=$?
  kill "$SERVER" 2>/dev/null || true
  wait "$SERVER" 2>/dev/null || true
  SERVER=
  return "$rc"
}

if run_case full; then
  [ "$(awk '/^start/{print $3} /^stop/{print $1}' "$STATE/docker.log")" = "$(printf '%s\n' cpu-P1-es stop cpu-P1-surch stop cpu-P2-es stop cpu-P2-surch stop cpu-P3-surch stop cpu-P1t-surch stop)" ] \
    && jq -se 'length == 6 and all(.[]; .applied == true and .simulated == true)' "$BENCH_OUT/cache-vidages.txt" >/dev/null \
    && ok "ordre ES puis surch par enveloppe, vidage avant chaque docker run, arrêt entre moteurs" || fail "ordre, arrêts ou caches"
  grep -q 'cpu-P1-es .*--cpus=2.5 .*--memory 8g --memory-swap 8g .*ES_JAVA_OPTS=-Xms4g -Xmx4g' "$STATE/docker.log" \
    && grep -q 'cpu-P1-surch .*--cpus=2.5 .*--memory 8g --memory-swap 8g' "$STATE/docker.log" \
    && grep -q 'cpu-P2-es .*--cpus=2 .*--memory 4g --memory-swap 4g .*ES_JAVA_OPTS=-Xms2g -Xmx2g' "$STATE/docker.log" \
    && grep -q 'cpu-P2-surch .*--cpus=2 .*--memory 4g --memory-swap 4g' "$STATE/docker.log" \
    && grep -q 'cpu-P3-surch .*--cpus=2 .*--memory 2g --memory-swap 2g' "$STATE/docker.log" \
    && grep -q 'cpu-P1t-surch .*--cpus=2.5 .*--memory 8g --memory-swap 8g.*SURCH_SEARCH_THREADS=3' "$STATE/docker.log" \
    && ok "CPU, mémoire, swap et tas conformes" || fail "drapeaux docker"
  awk 'BEGIN{ok=1} $1 != id {id=$1; n=0} {n++; if (($2 == "count") != (n == 4)) ok=0} END{exit !(ok && NR == 96)}' "$STATE/requests.log" \
    && ! grep -q 'invalid_cache_policy' "$STATE/requests.log" \
    && jq -se --slurpfile summary "$BENCH_OUT/g-summary.json" 'length == 72
      and all(group_by([.engine,.envelope])[]; map(.pass) == ["cold","cold","cold",1,1,1,2,2,2,3,3,3]
        and (.[0:3] | map(.read_bytes)) == [1536,2048,2560])
      and all(.[];
      ($summary[0].envelopes[.envelope].containers[.engine].background_cpu_us_per_ms) as $rate
      | .took == 39 and .timedOut == false
      and ((.cpu_us - (if .engine == "es" then 1000000 else 2000000 end) + $rate * .wall_ms) | fabs) <= 2)' \
      "$BENCH_OUT/g-cpu.jsonl" >/dev/null \
    && jq -e '[.envelopes[].containers[].background_cpu_us_per_ms] | any(. > 0)' "$BENCH_OUT/g-summary.json" >/dev/null \
    && ok "passe à froid avant le contrôle du corpus et la chauffe, CPU corrigé, lectures multi-périphériques" || fail "ordre, CPU ou io.stat"
  jq -e 'all(.envelopes.P1, .envelopes.P2;
      .parity.equal == 2 and .parity.mismatched == 1 and .parity.incomplete == 0
      and .families.unknown.bodies == 1 and .families["GET /search"].cpu_us.bodies == 2
      and .weighted_median.cpu_us.share == 0.75 and .weighted_median.cpu_us.surch_over_es > 1
      and all(.containers[]; .memory_peak_bytes == 321000 and .oom_count == null and .oom_killed == false and .restarts == 0 and .timeouts == 0))
      and all(.envelopes.P3, .envelopes.P1t; .parity == null and .families.unknown.wall_ms.surch > 0)
      and .cold_read_bytes == 36864
      and all(.envelopes[].containers[]; .measured_requests == 9 and .cold.requests == 3 and .cold.read_bytes == 6144
        and .cold.families["GET /search"].read_bytes == {median:2048,p95:2560,samples:2})' \
    "$BENCH_OUT/g-summary.json" >/dev/null \
    && ok "parité par corps, ratios par famille et pondérés, compteurs et pic mémoire" || fail "synthèse"
  jq -e 'all(.envelopes | to_entries[]; .key as $name | .value.containers.surch.env ==
      ({SURCH_SEARCH_QUEUE_CAPACITY:"1000",SURCH_SEARCH_QUEUE_BYTES:"104857600"}
       + (if $name == "P1t" then {SURCH_SEARCH_THREADS:"3"} else {} end)))' "$BENCH_OUT/g-summary.json" >/dev/null \
    && ok "configuration de file surch relevée, trois threads seulement pour P1t" || fail "environnement surch"
  if grep -rqs ZZRUNGFIXTURE "$BENCH_OUT" "$STATE/runner.log" "$STATE/server.log"; then
    fail "valeur de requête dans une sortie"
  else
    ok "aucun corps ni valeur dans les résultats ou les journaux"
  fi
else
  fail "rejeu nominal (voir $STATE/runner.log)"
fi

if G_ES_ENVELOPES='T:1:4g:2g' G_SURCH_ENVELOPES='T:1:4g' G_TIMEOUT_MS=5000 run_case timeout \
  && jq -se 'length == 24 and ([.[] | select(.timedOut)] | length) == 6 and any(.[]; .pass == 3 and .kind == "median" and .status == 200)' \
    "$BENCH_OUT/g-cpu.jsonl" >/dev/null; then
  ok "expiration HTTP inscrite et requêtes suivantes jouées"
else
  fail "délai par requête (voir $STATE/runner.log)"
fi

if G_ES_ENVELOPES='T:1:4g:2g' G_SURCH_ENVELOPES='T:1:4g' G_BUDGET_S=3 run_case budget \
  && grep -q 'arrêt sur budget' "$STATE/runner.log" \
  && jq -e 'all(.envelopes.T.containers[]; .stop_reason == "budget" and .measured_requests < 6)
      and .envelopes.T.parity.incomplete == 3' "$BENCH_OUT/g-summary.json" >/dev/null; then
  ok "budget borne une requête en vol et signale la couverture incomplète"
else
  fail "arrêt sur budget (voir $STATE/runner.log)"
fi

if G_ES_ENVELOPES='P1:1:4g:2g' G_SURCH_ENVELOPES='P1:1:4g P3:2:2g' T_READY=2 run_case failures \
  && jq -e '.envelopes.P1.containers.es.stop_reason == "not_ready"
      and (.envelopes.P1.containers.surch | .stop_reason == "oom" and .oom_killed and .oom_count == null)
      and (.envelopes.P3.containers.surch | .stop_reason == "complete" and .cold.requests == 3 and .measured_requests == 9)' \
    "$BENCH_OUT/g-summary.json" >/dev/null; then
  ok "échecs de santé et OOM enregistrés, enveloppe suivante mesurée"
else
  fail "reprise après échec (voir $STATE/runner.log)"
fi

if [ "$RC" -eq 0 ]; then printf 'PASS run-g.test.sh (%s)\n' "$W"; fi
exit "$RC"
