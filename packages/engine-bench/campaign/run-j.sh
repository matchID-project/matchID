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
RUN_J_VARIANT=${RUN_J_VARIANT:-j}
case "$RUN_J_VARIANT" in j|k|l|m) ;; *) printf '[run-j] RUN_J_VARIANT must be j, k, l or m (got %s)\n' "$RUN_J_VARIANT" >&2; exit 2 ;; esac
ROLE_TAG=j
RUNNER_TAG=run-j
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$RUN_J_VARIANT}
if [ "$RUN_J_VARIANT" = m ]; then
  EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-m.txt}
  S3_PREFIX=${S3_PREFIX:-campaign-v1-m}
else
  EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-j.txt}
  S3_PREFIX=${S3_PREFIX:-campaign-v1-j}
fi
RUN_MAX_S=${RUN_MAX_S:-9600}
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
if [ "$RUN_J_VARIANT" = m ]; then
  C_PROTOCOL_ID=m-replay-v1
  EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-m.txt}
else
  C_PROTOCOL_ID=j-v1
  EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-j.txt}
fi
REPLAY_WORKLOADS=${REPLAY_WORKLOADS:-R1a,R1b,R2x1,R2x4,R3}
REPLAY_PACK_KEY=${REPLAY_PACK_KEY:-replay/pack.sealed}
REPLAY_PACK_SHA256=${REPLAY_PACK_SHA256:-}
REPLAY_PACK_LOCAL=${REPLAY_PACK_LOCAL:-}
SURCH_BASELINE_IMAGE=${SURCH_BASELINE_IMAGE:-campaign-v1/surch:sha-6f21b85}
M_TMP_ROOT=
M_KEY_FILE=
M_SEALED_FILE=
M_PACK_DIR=
M_WORK_DIR=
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

m_shred_file() {
  local f=$1
  [ -e "$f" ] || [ -L "$f" ] || return 0
  if [ -f "$f" ] && command -v shred >/dev/null 2>&1; then
    shred -u -z -- "$f" 2>/dev/null || rm -f -- "$f"
  else
    rm -f -- "$f"
  fi
}

m_shred_dir() {
  local d=$1 f
  [ -n "$d" ] && [ -d "$d" ] || return 0
  while IFS= read -r -d '' f; do
    m_shred_file "$f"
  done < <(find "$d" -type f -print0 2>/dev/null || true)
  rm -rf -- "$d"
}

m_clean() {
  unset REPLAY_KEY_HEX || true
  if [ -n "$M_KEY_FILE" ]; then m_shred_file "$M_KEY_FILE"; M_KEY_FILE=; fi
  if [ -n "$M_SEALED_FILE" ]; then m_shred_file "$M_SEALED_FILE"; M_SEALED_FILE=; fi
  if [ -n "$M_PACK_DIR" ]; then m_shred_dir "$M_PACK_DIR"; M_PACK_DIR=; fi
  if [ -n "$M_WORK_DIR" ]; then m_shred_dir "$M_WORK_DIR"; M_WORK_DIR=; fi
  if [ -n "$M_TMP_ROOT" ]; then m_shred_dir "$M_TMP_ROOT"; M_TMP_ROOT=; fi
}

j_clean() {
  m_clean
  j_clean_parity
  h_clean
}

m_init_tmpfs() {
  local base=${M_TMPFS_DIR:-/dev/shm}
  if [ ! -d "$base" ] || [ ! -w "$base" ] || [ "$(stat -f -c %T "$base" 2>/dev/null || true)" != tmpfs ]; then
    die "Run M requires a writable tmpfs at $base (refusing disk fallback for key, pack, or records)"
  fi
  M_TMP_ROOT=$(mktemp -d "$base/m-replay.XXXXXX")
  chmod 700 "$M_TMP_ROOT"
  M_KEY_FILE=$M_TMP_ROOT/replay.key
  M_SEALED_FILE=$M_TMP_ROOT/pack.sealed
  M_PACK_DIR=$M_TMP_ROOT/pack
  M_WORK_DIR=$M_TMP_ROOT/work
  mkdir -m 700 -p "$M_PACK_DIR" "$M_WORK_DIR"
}

m_fetch_and_open() {
  local key_hex=${REPLAY_KEY_HEX:-}
  [[ "$key_hex" =~ ^[0-9a-fA-F]{64}$ ]] || die "REPLAY_KEY_HEX missing or not 64 hex chars"
  ( umask 077; printf '%s\n' "$key_hex" > "$M_KEY_FILE" )
  chmod 600 "$M_KEY_FILE"
  unset REPLAY_KEY_HEX key_hex

  if [ -n "$REPLAY_PACK_LOCAL" ]; then
    [ -s "$REPLAY_PACK_LOCAL" ] || die "REPLAY_PACK_LOCAL missing"
    ( umask 077; cp -- "$REPLAY_PACK_LOCAL" "$M_SEALED_FILE" )
    chmod 600 "$M_SEALED_FILE"
  else
    [ "$S3_ON" = 1 ] || die "S3 required to fetch sealed replay pack"
    ( umask 077
      timeout 1800 s5cmd --endpoint-url "$S3_ENDPOINT" cp \
        "s3://$S3_BUCKET/$S3_PREFIX/$REPLAY_PACK_KEY" "$M_SEALED_FILE" >/dev/null
    ) || die "Failed to fetch sealed replay pack from S3 prefix $S3_PREFIX"
    chmod 600 "$M_SEALED_FILE"
  fi

  if [ -n "$REPLAY_PACK_SHA256" ]; then
    [[ "$REPLAY_PACK_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "REPLAY_PACK_SHA256 invalid"
    [ "$(sha256sum "$M_SEALED_FILE" | cut -d' ' -f1)" = "$REPLAY_PACK_SHA256" ] \
      || die "Sealed replay pack sha256 mismatch"
  fi

  node "$J_DIR/replay-seal.mjs" open --in "$M_SEALED_FILE" --key "$M_KEY_FILE" --out "$M_PACK_DIR" \
    || die "Failed to open sealed replay pack"

  # Destroy key file and sealed copy immediately after opening.
  m_shred_file "$M_KEY_FILE"; M_KEY_FILE=
  m_shred_file "$M_SEALED_FILE"; M_SEALED_FILE=
}

m_replay_engine() {
  local label=$1 kind=$2 image_override=${3:-}
  local name url vol port cpuset cg_dir= cg_json restarts=null status=ok
  local saved_surch_image=$SURCH_IMAGE saved_surch_volume=$SURCH_VOLUME
  local run_deadline=$(( (RUN_DEADLINE_EPOCH - J_PACK_RESERVE_S) * 1000 ))
  local deadline ready_deadline

  phase "replay-$label"
  if [ "$DRY" = "1" ]; then
    drop_caches "replay-$label"
    log "DRY replay-$label: fresh ingest + container --cpus=$J_P1_CPUS --memory=$J_P1_MEM (ES heap $J_P1_ES_HEAP), workloads=$REPLAY_WORKLOADS, image=${image_override:-default}"
    return 0
  fi

  stop_all_engines
  [ -z "$(engines_running)" ] || die "replay-$label: an engine is still running"

  if [ "$kind" = es ]; then
    name=$ES_NAME; url=$ES_URL; vol=$ES_VOLUME; port=$ES_PORT; cpuset=$CPUSET_ES
  else
    name=$SURCH_NAME; url=$SURCH_URL; port=$SURCH_PORT; cpuset=$CPUSET_SURCH
    if [ "$label" = surch-baseline ]; then
      vol=${SURCH_VOLUME}-baseline
      SURCH_VOLUME=$vol
    else
      vol=$SURCH_VOLUME
    fi
    if [ -n "$image_override" ]; then SURCH_IMAGE=$image_override; fi
  fi

  # Fresh ingest for this engine.
  if [ "$kind" = es ]; then
    start_es
    ingest_engine es "$ES_URL"
    record_count es "replay-$label-ingest" "$ES_URL" "$INDEX"
    stop_engine "$ES_NAME"
  else
    start_surch "$name" "$vol" "$port" "$cpuset"
    c_index_state "replay-$label-ingest" "$name" fresh
    ingest_engine surch "$SURCH_URL"
    [ -f "$OUT/bulk-surch.json" ] && mv -f -- "$OUT/bulk-surch.json" "$OUT/bulk-$label.json"
    record_count surch "replay-$label-ingest" "$SURCH_URL" "$INDEX"
    stop_engine "$name"
  fi

  DROP_APPLIED=false
  drop_caches "replay-$label"
  [ "$DROP_APPLIED" = true ] || die "replay-$label: drop_caches not applied"

  deadline=$run_deadline
  if [ "$kind" = surch ]; then
    local -a inherited_env=("${SURCH_MANIFEST_ENV[@]}") SURCH_MANIFEST_ENV=()
    local kv
    for kv in "${inherited_env[@]}"; do
      case "${kv%%=*}" in SURCH_SEARCH_THREADS|SURCH_SEARCH_QUEUE_CAPACITY|SURCH_SEARCH_QUEUE_BYTES) continue ;; esac
      SURCH_MANIFEST_ENV+=("$kv")
    done
    SURCH_MANIFEST_ENV+=(SURCH_SEARCH_QUEUE_CAPACITY=1000 SURCH_SEARCH_QUEUE_BYTES=104857600)
  fi

  local -a opts=("--cpus=$J_P1_CPUS" --log-driver=none --pull=never)
  transition_begin start "$name" "replay-$label"
  status=start_failed
  if { [ "$kind" = es ] && es_docker_run "$J_P1_MEM" "$J_P1_ES_HEAP" "${opts[@]}"; } >/dev/null \
      || { [ "$kind" = surch ] && surch_docker_run "$name" "$vol" "$port" "$cpuset" "$J_P1_MEM" "${opts[@]}"; } >/dev/null; then
    ready_deadline=$(( $(now_ms) + T_READY * 1000 ))
    if [ "$ready_deadline" -gt "$deadline" ]; then ready_deadline=$deadline; fi
    status=not_ready
    if g_wait_ready "$name" "$url" "$ready_deadline"; then status=ready; fi
  fi
  transition_end start "$name"

  if [ "$status" = ready ]; then
    if [ "$kind" = surch ]; then
      c_index_state "replay-$label" "$name" reopened
      c_reopen_check "replay-$label" "$name"
      surch_conditions_record "$name"
    fi
    record_count "$kind" "replay-$label" "$url" "$INDEX"
    cg_dir=$(g_cgroup "$name") || cg_dir=
    local -a rr_args=(--pack "$M_PACK_DIR" --engine "$label" --url "$url"
      --out "$M_WORK_DIR/$label.ndjson" --workloads "$REPLAY_WORKLOADS"
      --timeout-ms "$J_REQUEST_TIMEOUT_MS")
    if [ -n "$cg_dir" ]; then rr_args+=(--cgroup "$cg_dir"); fi
    rr_args+=(--container "$name")
    node "$J_DIR/replay-run.mjs" "${rr_args[@]}" || status=partial
    record_caps "$name" "replay-$label"
  else
    J_MARKER=PARTIAL
  fi

  cg_json=$(j_read_cgroup_mem "$name")
  restarts=$(docker inspect -f '{{.RestartCount}}' "$name" 2>/dev/null || echo null)
  [[ "$restarts" =~ ^[0-9]+$ ]] || restarts=null
  jq -nc --arg label "$label" --arg status "$status" --argjson cg "$cg_json" --argjson restarts "$restarts" \
    '{schema:"campaign-v1/m-caps", engine:$label, status:$status, restarts:$restarts} + $cg' \
    > "$OUT/m-caps-$label.json"
  if [ "$status" != ready ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ] || [ "${restarts:-null}" != 0 ]; then
    J_MARKER=PARTIAL
  fi

  stop_all_engines
  SURCH_IMAGE=$saved_surch_image
  SURCH_VOLUME=$saved_surch_volume
}

m_run() {
  phase m-replay
  if [ "$DRY" = "1" ]; then
    log "DRY Run M replay: fetch sealed pack s3://.../$S3_PREFIX/$REPLAY_PACK_KEY, key from REPLAY_KEY_HEX via 0600 tmpfs file, open via replay-seal.mjs"
    m_replay_engine es es
    m_replay_engine surch-baseline surch "$SURCH_BASELINE_IMAGE"
    m_replay_engine surch-candidate surch
    log "DRY Run M report: replay-report.mjs -> summary.json + summary.md (aggregates only), shred pack/key/work before upload"
    return 0
  fi

  m_init_tmpfs
  m_fetch_and_open
  m_replay_engine es es
  m_replay_engine surch-baseline surch "$SURCH_BASELINE_IMAGE"
  m_replay_engine surch-candidate surch

  node "$J_DIR/replay-report.mjs" \
    --es "$M_WORK_DIR/es.ndjson" \
    --baseline "$M_WORK_DIR/surch-baseline.ndjson" \
    --candidate "$M_WORK_DIR/surch-candidate.ndjson" \
    --meta "$M_PACK_DIR/meta.json" \
    --out-json "$OUT/summary.json" \
    --out-md "$OUT/summary.md" || J_MARKER=PARTIAL
  chmod 644 "$OUT/summary.json" "$OUT/summary.md" 2>/dev/null || true
  if [ -f "$M_PACK_DIR/meta.json" ]; then
    cp -- "$M_PACK_DIR/meta.json" "$OUT/replay-meta.json"
    chmod 644 "$OUT/replay-meta.json"
  fi
  # Shred opened pack, key file and per-request working dir BEFORE upload.
  m_clean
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
  if [ "$RUN_J_VARIANT" != m ] && [ -f "$G_BODIES_FILE" ]; then
    if [ -n "${H_PRIVATE_DIR:-}" ]; then h_finish; fi
    node "$J_DIR/h-report.mjs" "$G_BODIES_FILE" "$RUN/$G_ROLE-containers.jsonl" "$OUT" j \
      || log "Run J report unavailable"
  fi
  c_write_reopen_report || true
  c_write_surch_env_report || true
  printf 'role: j (run-j.sh, variant %s, protocol %s); surch source: fresh ingest\n' "$RUN_J_VARIANT" "$C_PROTOCOL_ID" >> "$OUT/versions.txt"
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
if [ "$DRY" != 1 ] && [ "$RUN_J_VARIANT" != m ] && { phase_enabled cpu || phase_enabled parity; }; then
  j_init
fi

load_s3
write_surch_env
network_up
start_sampler
if [ "$RUN_J_VARIANT" = m ]; then
  m_run
else
  if phase_enabled ingest; then j_ingest; fi
  if phase_enabled cpu; then g_cpu; fi
  if phase_enabled parity; then j_parity; fi
fi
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
