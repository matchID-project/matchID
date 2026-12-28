#!/usr/bin/env bash
# run-i.sh — Run I parity classification (campaign v1):
# ES 8.6.1 ingest + fresh surch ingest (5e240ce), then ONLY the 292-query
# parity leg with comparator classification and cache discipline.
#
#   ./run-i.sh --dry-run | --check-expected | --local | --no-poweroff | --no-push
#   ./run-i.sh --phases=ingest,parity --expect-count=N --corpus=<f> --scale=<l>
set -Eeuo pipefail
export LC_ALL=C
export HOME=${HOME:-/root}

I_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
export RUN_I=1
ROLE_TAG=i
RUNNER_TAG=run-i
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-i}
EXPECTED_FILES=${EXPECTED_FILES:-$I_DIR/expected-files-i.txt}
RUN_MAX_S=${RUN_MAX_S:-9000}
S3_PREFIX=${S3_PREFIX:-campaign-v1-i}
T_INGEST=${I_INGEST_TIMEOUT_S:-3600}

I_ARGS=("$@")
set --
RUN_G_AS_LIB=1
# shellcheck source=run-g.sh
. "$I_DIR/run-g.sh"
set -- "${I_ARGS[@]}"
unset I_ARGS

ROLE_TAG=i
RUNNER_TAG=run-i
C_PROTOCOL_ID=i-parity-v1
EXPECTED_FILES=${EXPECTED_FILES:-$I_DIR/expected-files-i.txt}
T_INGEST=${I_INGEST_TIMEOUT_S:-3600}
I_PARITY_BUDGET_S=${I_PARITY_BUDGET_S:-900}
I_REQUEST_TIMEOUT_MS=${I_REQUEST_TIMEOUT_MS:-30000}
I_PACK_RESERVE_S=${I_PACK_RESERVE_S:-600}
I_P1_CPUS=${I_P1_CPUS:-2.5}
I_P1_MEM=${I_P1_MEM:-8g}
I_P1_ES_HEAP=${I_P1_ES_HEAP:-4g}
H_EXTRA_BODIES_FILE=${H_EXTRA_BODIES_FILE:-$IN/private/realq/h-extra-bodies.ndjson}
I_PRIVATE_DIR=
I_MARKER=DONE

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
    *) printf '[run-i] unknown option (see --help)\n' >&2; exit 2 ;;
  esac
done

for setting in T_INGEST I_PARITY_BUDGET_S I_REQUEST_TIMEOUT_MS I_PACK_RESERVE_S; do
  [[ "${!setting}" =~ ^[1-9][0-9]{0,8}$ ]] || die "$setting must be a positive integer"
done
unset setting

i_clean() {
  if [ -n "$I_PRIVATE_DIR" ]; then
    rm -f -- "$I_PRIVATE_DIR/parity.key" "$I_PRIVATE_DIR/parity-es.json" "$I_PRIVATE_DIR/parity-surch.json"
    rmdir -- "$I_PRIVATE_DIR" 2>/dev/null || true
    I_PRIVATE_DIR=
  fi
}

i_init() {
  local canonical_out private_path
  canonical_out=$(realpath -- "$OUT")
  for private_path in "$RUN" "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE"; do
    private_path=$(realpath -- "$private_path") || die "Run I private path missing"
    [[ "$private_path" != "$canonical_out" && "$private_path" != "$canonical_out/"* ]] \
      || die "Run I private paths must be outside results"
    if [ "$private_path" != "$(realpath -- "$RUN")" ]; then
      [ "$(stat -c %a "$private_path" 2>/dev/null || true)" = 600 ] || die "$private_path must be mode 600"
    fi
  done
  local expected
  expected=$(node "$I_DIR/h-legs.mjs" check "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE") || die "Run I private sample invalid"
  [ "$expected" = 292 ] || die "Run I requires 88 G, 200 nested-msm and 4 fuzzy positions"
  I_PRIVATE_DIR=$(mktemp -d "$RUN/i-parity.XXXXXX")
  node "$I_DIR/h-legs.mjs" key "$I_PRIVATE_DIR"
}

i_read_cgroup_mem() {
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

i_ingest() {
  phase ingest
  if [ "$DRY" = "1" ]; then
    log "DRY ingest sequential: ES alone (queries.cache.enabled=false, timeout ${T_INGEST}s) then fresh surch alone (timeout ${T_INGEST}s, record docs/s, RSS and memory.peak)"
    return 0
  fi
  start_es
  ingest_engine es "$ES_URL"
  record_count es avant "$ES_URL" "$INDEX"
  if [ ! -s "$OUT/bulk-es.json" ] || [ "$(jq -r '.ok // false' "$OUT/bulk-es.json" 2>/dev/null)" != true ]; then
    I_MARKER=PARTIAL
  fi
  stop_engine "$ES_NAME"

  start_surch "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH"
  c_index_state ingest "$SURCH_NAME" fresh
  ingest_engine surch "$SURCH_URL"
  record_count surch avant "$SURCH_URL" "$INDEX"
  local cg_json bulk_ok=false docs_s=null wall_s=null refresh_s=null docs=null item_err=null hard_fail=null
  cg_json=$(i_read_cgroup_mem "$SURCH_NAME")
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
    I_MARKER=PARTIAL
  fi
  stop_engine "$SURCH_NAME"
}

i_parity_engine() {
  local engine=$1 name url label status=budget
  local run_deadline=$(( (RUN_DEADLINE_EPOCH - I_PACK_RESERVE_S) * 1000 ))
  local deadline ready_deadline remaining dir cg_json restarts=null
  label="parity-P1-$engine"
  phase "$label"
  if [ "$engine" = es ]; then name=$ES_NAME; url=$ES_URL; else name=$SURCH_NAME; url=$SURCH_URL; fi

  if [ "$DRY" = "1" ]; then
    drop_caches "$label"
    log "DRY $label: fresh container --cpus=$I_P1_CPUS --memory=$I_P1_MEM (ES heap $I_P1_ES_HEAP), 292 parity queries (?request_cache=false), comparator summary"
    return 0
  fi

  stop_all_engines
  [ -z "$(engines_running)" ] || die "$label: an engine is still running"

  deadline=$(( $(now_ms) + I_PARITY_BUDGET_S * 1000 ))
  if [ "$deadline" -gt "$run_deadline" ]; then deadline=$run_deadline; fi
  if [ "$(( deadline - $(now_ms) ))" -le 5000 ]; then
    I_MARKER=PARTIAL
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
  local -a opts=("--cpus=$I_P1_CPUS" --log-driver=none --pull=never)
  status=start_failed
  if { [ "$engine" = es ] && es_docker_run "$I_P1_MEM" "$I_P1_ES_HEAP" "${opts[@]}"; } >/dev/null \
      || { [ "$engine" = surch ] && surch_docker_run "$name" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" "$I_P1_MEM" "${opts[@]}"; } >/dev/null; then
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
      timeout "$(( (remaining + 999) / 1000 + 2 ))" node "$I_DIR/i-parity.mjs" measure \
        "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" "$OUT" "$I_PRIVATE_DIR" "$engine" "$url" "$INDEX" \
        "$remaining" "$I_REQUEST_TIMEOUT_MS" || status=partial
    else
      status=budget
    fi
    record_caps "$name" "$label"
  fi

  cg_json=$(i_read_cgroup_mem "$name")
  restarts=$(docker inspect -f '{{.RestartCount}}' "$name" 2>/dev/null || echo null)
  [[ "$restarts" =~ ^[0-9]+$ ]] || restarts=null
  if [ "$status" != complete ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ] || [ "${restarts:-null}" != 0 ]; then
    I_MARKER=PARTIAL
  fi
  stop_all_engines
}

i_parity() {
  i_parity_engine es
  i_parity_engine surch
  if [ "$DRY" != "1" ]; then
    node "$I_DIR/i-parity.mjs" summary "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" \
      "$I_PRIVATE_DIR" "$OUT" "$OUT/i-parity.json" "$IN/manifest.json" || I_MARKER=PARTIAL
    i_clean
  fi
}

collect_evidence() {
  lib_collect_evidence || log "partial library evidence collection"
  c_write_reopen_report || true
  c_write_surch_env_report || true
  printf 'role: i (run-i.sh, protocol %s); surch source: fresh ingest\n' "$C_PROTOCOL_ID" >> "$OUT/versions.txt"
}

finalize() {
  i_clean
  lib_finalize "$@"
}

eval "$(declare -f cleanup | sed '1s/^cleanup/lib_cleanup/')"
cleanup() {
  i_clean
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
if [ "$DRY" != 1 ] && phase_enabled parity; then
  i_init
fi

load_s3
write_surch_env
network_up
start_sampler
if phase_enabled ingest; then i_ingest; fi
if phase_enabled parity; then i_parity; fi
stop_sampler
if [ "$I_MARKER" = PARTIAL ]; then
  REASON="one or more Run I ingest or parity checks did not complete cleanly"
fi
finalize "$I_MARKER"
exit "$PACK_RC"
