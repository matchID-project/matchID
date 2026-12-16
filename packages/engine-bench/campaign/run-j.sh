#!/usr/bin/env bash
# run-j.sh — Run J CPU re-measure + parity on surch 89f893a (campaign v1):
# fresh ingest on ES 8.6.1 and surch (SURCH_IDMAP_DISK=1, SURCH_PREFIX_DISK=1,
# SURCH_PHASE_METRICS absent), then Run H CPU/msearch/throughput legs, then
# Run I extended parity classification with value-free boundary exports.
#
#   ./run-j.sh --dry-run | --check-expected | --local | --no-poweroff | --no-push
#   ./run-j.sh --phases=ingest,cpu,parity --expect-count=N --corpus=<f> --scale=<l>
set -Eeuo pipefail
export LC_ALL=C
export HOME=${HOME:-/root}

J_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
export RUN_J=1
ROLE_TAG=j
RUNNER_TAG=run-j
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-j}
EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-j.txt}
RUN_MAX_S=${RUN_MAX_S:-9600}
S3_PREFIX=${S3_PREFIX:-campaign-v1-j}
T_INGEST=${J_INGEST_TIMEOUT_S:-3600}
G_BUDGET_S=${G_BUDGET_S:-600}
G_PACK_RESERVE_S=${G_PACK_RESERVE_S:-900}
D_SURCH_SOURCE=ingest

J_ARGS=("$@")
set --
RUN_G_AS_LIB=1
# shellcheck source=run-g.sh
. "$J_DIR/run-g.sh"
set -- "${J_ARGS[@]}"
unset J_ARGS

ROLE_TAG=j
RUNNER_TAG=run-j
C_PROTOCOL_ID=j-v1
EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-j.txt}
T_INGEST=${J_INGEST_TIMEOUT_S:-3600}
J_PARITY_BUDGET_S=${J_PARITY_BUDGET_S:-900}
J_REQUEST_TIMEOUT_MS=${J_REQUEST_TIMEOUT_MS:-30000}
J_PACK_RESERVE_S=${J_PACK_RESERVE_S:-900}
J_P1_CPUS=${J_P1_CPUS:-2.5}
J_P1_MEM=${J_P1_MEM:-8g}
J_P1_ES_HEAP=${J_P1_ES_HEAP:-4g}
H_EXTRA_BODIES_FILE=${H_EXTRA_BODIES_FILE:-$IN/private/realq/h-extra-bodies.ndjson}
J_PRIVATE_DIR=
J_MARKER=DONE
D_SURCH_SOURCE=ingest

for arg in "$@"; do
  case "$arg" in
    --local) LOCAL=1; POWEROFF=0 ;;
    --no-poweroff) POWEROFF=0 ;;
    --dry-run) DRY=1; POWEROFF=0; PUSH=0 ;;
    --check-expected) CHECK_EXPECTED=1; POWEROFF=0; PUSH=0 ;;
    --no-push) PUSH=0 ;;
    --phases=*) PHASES=${arg#*=} ;;
    --expect-count=*) EXPECT_COUNT=${arg#*=} ;;
    --corpus=*) CORPUS_ZST=${arg#*=} ;;
    --scale=*) SCALE_LABEL=${arg#*=} ;;
    -h|--help) sed -n '2,/^set -Eeuo/p' "$0" | grep -v '^set -Eeuo' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf '[run-j] unknown option (see --help)\n' >&2; exit 2 ;;
  esac
done

for setting in T_INGEST J_PARITY_BUDGET_S J_REQUEST_TIMEOUT_MS J_PACK_RESERVE_S; do
  [[ "${!setting}" =~ ^[1-9][0-9]{0,8}$ ]] || die "$setting must be a positive integer"
done
unset setting

j_clean_parity() {
  if [ -n "$J_PRIVATE_DIR" ]; then
    rm -f -- "$J_PRIVATE_DIR/parity.key" "$J_PRIVATE_DIR/parity-es.json" "$J_PRIVATE_DIR/parity-surch.json"
    rmdir -- "$J_PRIVATE_DIR" 2>/dev/null || true
    J_PRIVATE_DIR=
  fi
}

j_clean() {
  j_clean_parity
  h_clean
}

j_init() {
  local canonical_out private_path expected
  canonical_out=$(realpath -- "$OUT")
  for private_path in "$RUN" "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE"; do
    private_path=$(realpath -- "$private_path") || die "Run J private path missing"
    [[ "$private_path" != "$canonical_out" && "$private_path" != "$canonical_out/"* ]] \
      || die "Run J private paths must be outside results"
    if [ "$private_path" != "$(realpath -- "$RUN")" ]; then
      [ "$(stat -c %a "$private_path" 2>/dev/null || true)" = 600 ] || die "$private_path must be mode 600"
    fi
  done
  node "$J_DIR/g-cpu.mjs" check "$G_BODIES_FILE" || die "G_BODIES_FILE invalid"
  expected=$(node "$J_DIR/h-legs.mjs" check "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE") || die "Run J private sample invalid"
  [ "$expected" = 292 ] || die "Run J requires 88 G, 200 nested-msm and 4 fuzzy positions"
  if phase_enabled cpu; then
    h_init
  fi
  if phase_enabled parity; then
    J_PRIVATE_DIR=$(mktemp -d "$RUN/j-parity.XXXXXX")
    node "$J_DIR/h-legs.mjs" key "$J_PRIVATE_DIR"
  fi
}

j_read_cgroup_mem() {
  local name=$1 dir peak=null cur=null anon=null oom_count=null oom_killed=null
  dir=$(g_cgroup "$name") || dir=
  if [ -n "$dir" ]; then
    peak=$(head -1 "$dir/memory.peak" 2>/dev/null || echo null)
    [[ "$peak" =~ ^[0-9]+$ ]] || peak=null
    cur=$(head -1 "$dir/memory.current" 2>/dev/null || echo null)
    [[ "$cur" =~ ^[0-9]+$ ]] || cur=null
    anon=$(awk '$1 == "anon" {print $2}' "$dir/memory.stat" 2>/dev/null || echo null)
    [[ "$anon" =~ ^[0-9]+$ ]] || anon=null
    oom_count=$(awk '$1 == "oom_kill" {print $2}' "$dir/memory.events" 2>/dev/null || echo null)
    [[ "$oom_count" =~ ^[0-9]+$ ]] || oom_count=null
  fi
  oom_killed=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo null)
  case "$oom_killed" in true|false) ;; *) oom_killed=null ;; esac
  jq -nc --argjson peak "$peak" --argjson cur "$cur" --argjson anon "$anon" \
    --argjson oom_count "$oom_count" --argjson oom_killed "$oom_killed" \
    '{memory_peak_bytes:$peak, memory_current_bytes:$cur, rss_anon_bytes:$anon, oom_kill:$oom_count, docker_oom_killed:$oom_killed}'
}

j_ingest() {
  phase ingest
  if [ "$DRY" = "1" ]; then
    log "DRY ingest sequential: ES alone (queries.cache.enabled=false, timeout ${T_INGEST}s) then fresh surch alone (SURCH_IDMAP_DISK=1 SURCH_PREFIX_DISK=1, SURCH_PHASE_METRICS absent, timeout ${T_INGEST}s, record docs/s, RSS and memory.peak)"
    return 0
  fi
  start_es
  ingest_engine es "$ES_URL"
  record_count es avant "$ES_URL" "$INDEX"
  if [ ! -s "$OUT/bulk-es.json" ] || [ "$(jq -r '.ok // false' "$OUT/bulk-es.json" 2>/dev/null)" != true ]; then
    J_MARKER=PARTIAL
  fi
  stop_engine "$ES_NAME"

  start_surch "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH"
  c_index_state ingest "$SURCH_NAME" fresh
  ingest_engine surch "$SURCH_URL"
  record_count surch avant "$SURCH_URL" "$INDEX"
  local cg_json bulk_ok=false docs_s=null wall_s=null refresh_s=null docs=null item_err=null hard_fail=null
  cg_json=$(j_read_cgroup_mem "$SURCH_NAME")
  if [ -s "$OUT/bulk-surch.json" ]; then
    bulk_ok=$(jq -r '.ok // false' "$OUT/bulk-surch.json" 2>/dev/null || echo false)
    docs_s=$(jq -c '.docs_per_s // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    wall_s=$(jq -c '.wall_s // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    refresh_s=$(jq -c '.refresh_s // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    docs=$(jq -c '.docs // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    item_err=$(jq -c '.item_errors // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    hard_fail=$(jq -c '.hard_failures // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
  fi
  jq -nc --argjson cg "$cg_json" --argjson ok "$bulk_ok" --argjson docs "$docs" \
    --argjson expected "$EXPECT_COUNT" --argjson docs_s "$docs_s" --argjson wall_s "$wall_s" \
    --argjson refresh_s "$refresh_s" --argjson item_err "$item_err" --argjson hard_fail "$hard_fail" \
    '{schema:"campaign-v1/surch-ingest", ok:$ok, docs:$docs, expected:$expected,
      docs_per_s:$docs_s, wall_s:$wall_s, refresh_s:$refresh_s,
      item_errors:$item_err, hard_failures:$hard_fail} + $cg' > "$OUT/surch-ingest.json"
  if [ "$bulk_ok" != true ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ]; then
    J_MARKER=PARTIAL
  fi
  stop_engine "$SURCH_NAME"
}

j_parity_engine() {
  local engine=$1 name url label status=budget
  local run_deadline=$(( (RUN_DEADLINE_EPOCH - J_PACK_RESERVE_S) * 1000 ))
  local deadline ready_deadline remaining cg_json restarts=null
  label="parity-P1-$engine"
  phase "$label"
  if [ "$engine" = es ]; then name=$ES_NAME; url=$ES_URL; else name=$SURCH_NAME; url=$SURCH_URL; fi

  if [ "$DRY" = "1" ]; then
    drop_caches "$label"
    log "DRY $label: fresh container --cpus=$J_P1_CPUS --memory=$J_P1_MEM (ES heap $J_P1_ES_HEAP), 292 parity queries (?request_cache=false), extended comparator + boundary summary"
    return 0
  fi

  stop_all_engines
  [ -z "$(engines_running)" ] || die "$label: an engine is still running"

  deadline=$(( $(now_ms) + J_PARITY_BUDGET_S * 1000 ))
  if [ "$deadline" -gt "$run_deadline" ]; then deadline=$run_deadline; fi
  if [ "$(( deadline - $(now_ms) ))" -le 5000 ]; then
    J_MARKER=PARTIAL
    return 0
  fi

  DROP_APPLIED=false
  drop_caches "$label"
  [ "$DROP_APPLIED" = true ] || die "$label: drop_caches not applied"

  if [ "$engine" = surch ]; then
    local -a inherited_env=("${SURCH_MANIFEST_ENV[@]}") SURCH_MANIFEST_ENV=()
    local kv
    for kv in "${inherited_env[@]}"; do
      case "${kv%%=*}" in SURCH_SEARCH_THREADS|SURCH_SEARCH_QUEUE_CAPACITY|SURCH_SEARCH_QUEUE_BYTES) continue ;; esac
      SURCH_MANIFEST_ENV+=("$kv")
    done
    SURCH_MANIFEST_ENV+=(SURCH_SEARCH_QUEUE_CAPACITY=1000 SURCH_SEARCH_QUEUE_BYTES=104857600)
  fi

  transition_begin start "$name" "$label"
  local -a opts=("--cpus=$J_P1_CPUS" --log-driver=none --pull=never)
  status=start_failed
  if { [ "$engine" = es ] && es_docker_run "$J_P1_MEM" "$J_P1_ES_HEAP" "${opts[@]}"; } >/dev/null \
      || { [ "$engine" = surch ] && surch_docker_run "$name" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" "$J_P1_MEM" "${opts[@]}"; } >/dev/null; then
    ready_deadline=$(( $(now_ms) + T_READY * 1000 ))
    if [ "$ready_deadline" -gt "$deadline" ]; then ready_deadline=$deadline; fi
    status=not_ready
    if g_wait_ready "$name" "$url" "$ready_deadline"; then
      status=ready
    fi
  fi
  transition_end start "$name"

  if [ "$status" = ready ]; then
    if [ "$engine" = surch ]; then
      c_index_state parity "$SURCH_NAME" reopened
      c_reopen_check parity-surch "$SURCH_NAME"
      surch_conditions_record "$SURCH_NAME"
    fi
    record_count "$engine" parity "$url" "$INDEX"
    remaining=$(( deadline - $(now_ms) ))
    if [ "$remaining" -gt 0 ]; then
      status=complete
      timeout "$(( (remaining + 999) / 1000 + 2 ))" node "$J_DIR/i-parity.mjs" measure \
        "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" "$OUT" "$J_PRIVATE_DIR" "$engine" "$url" "$INDEX" \
        "$remaining" "$J_REQUEST_TIMEOUT_MS" j-parity || status=partial
    else
      status=budget
    fi
    record_caps "$name" "$label"
  fi

  cg_json=$(j_read_cgroup_mem "$name")
  restarts=$(docker inspect -f '{{.RestartCount}}' "$name" 2>/dev/null || echo null)
  [[ "$restarts" =~ ^[0-9]+$ ]] || restarts=null
  if [ "$status" != complete ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ] || [ "${restarts:-null}" != 0 ]; then
    J_MARKER=PARTIAL
  fi
  stop_all_engines
}

j_parity() {
  j_parity_engine es
  j_parity_engine surch
  if [ "$DRY" != "1" ]; then
    node "$J_DIR/i-parity.mjs" summary "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" \
      "$J_PRIVATE_DIR" "$OUT" "$OUT/j-parity.json" "$IN/manifest.json" j-parity || J_MARKER=PARTIAL
    j_clean_parity
  fi
}

collect_evidence() {
  lib_collect_evidence || log "partial library evidence collection"
  if [ -f "$G_BODIES_FILE" ]; then
    if [ -n "${H_PRIVATE_DIR:-}" ]; then h_finish; fi
    node "$J_DIR/h-report.mjs" "$G_BODIES_FILE" "$RUN/$G_ROLE-containers.jsonl" "$OUT" j \
      || log "Run J report unavailable"
  fi
  c_write_reopen_report || true
  c_write_surch_env_report || true
  printf 'role: j (run-j.sh, protocol %s); surch source: fresh ingest\n' "$C_PROTOCOL_ID" >> "$OUT/versions.txt"
}

finalize() {
  j_clean
  lib_finalize "$@"
}

eval "$(declare -f cleanup | sed '1s/^cleanup/lib_cleanup/')"
cleanup() {
  j_clean
  lib_cleanup
}

PACK_RC=0
FINALIZED=0
trap 'on_error $LINENO' ERR
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap on_exit EXIT

if [ "$CHECK_EXPECTED" = 1 ]; then
  n=$(missing_expected)
  log "missing expected files: $n (list $EXPECTED_FILES)"
  [ "$n" = 0 ] && exit 0
  exit 1
fi

init_outputs
preflight
c_preflight
if [ "$DRY" != 1 ] && { phase_enabled cpu || phase_enabled parity; }; then
  j_init
fi

load_s3
write_surch_env
network_up
start_sampler
if phase_enabled ingest; then j_ingest; fi
if phase_enabled cpu; then g_cpu; fi
if phase_enabled parity; then j_parity; fi
stop_sampler

if [ "$G_MARKER" = PARTIAL ]; then
  J_MARKER=PARTIAL
fi
if [ "$DRY" != 1 ] && [ -s "$OUT/surch-conditions.jsonl" ]; then
  if jq -se 'any(.[]; (.toggles_present | length) > 0)' "$OUT/surch-conditions.jsonl" >/dev/null 2>&1; then
    J_MARKER=PARTIAL
  fi
fi
if [ "$J_MARKER" = PARTIAL ]; then
  REASON="one or more Run J ingest, CPU, supplemental or parity checks did not complete cleanly"
fi
finalize "$J_MARKER"
exit "$PACK_RC"
