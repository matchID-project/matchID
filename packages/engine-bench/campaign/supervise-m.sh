#!/usr/bin/env bash
# supervise-m.sh — workstation conductor for the Run M parallel multi-VM fleet.
# Contract: REDESIGN.md section 4 & 5, AMEND2.md (3 PRO2-L builders + 5 BASIC3-X4C-16G serving VMs).
#
#   Stage 0 (builders):
#     ./supervise-m.sh --stage=0 --out=<dir> [--source=local:<dir>] [--since=<iso>] [--poll-s=15]
#   Stage 1 (serving):
#     ./supervise-m.sh --stage=1 --out=<dir> --hosts-file=<hosts.json> --key-file=<replay.key> \
#       [--source=local:<dir>] [--since=<iso>] [--poll-s=15] [--sync-wait-max-s=300] [--replica-fallback-s=180]
#
# Privacy: the replay key is read strictly from --key-file (mode 600), streamed over SSH stdin,
# never echoed to stdout/stderr/logs, and never passed in argv.
if [[ ${BENCH_PROFILE:-} == reframe ]]; then
  if [[ ${1:-} == --wave ]]; then exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/wave.mjs" "$@"; fi
  if [[ ${1:-} == --schedule ]]; then exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/wave.mjs"; fi
  exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/phase-gate.mjs" "$@"
fi
set -Eeuo pipefail
export LC_ALL=C

S_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
STAGE=1
OUT=
SOURCE=
S3_PREFIX=${S3_PREFIX:-campaign-v1-m}
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
S3_REGION=${S3_REGION:-fr-par}
ZONE=${BENCH_ZONE:-fr-par-1}
HOSTS_FILE=
KEY_FILE=
SKIP_KEY_PUSH=0
POLL_S=15
SYNC_WAIT_MAX_S=300
REPLICA_FALLBACK_S=180
GO_LEAD_S=15
KEY_PUSH_TIMEOUT_S=300
SINCE=
UNTIL_EPOCH=0
MAX_WAIT_S=3600
SSH_CMD=${SUPERVISE_SSH_CMD:-ssh}
META_FILE=
INDEXING_DIR=
DRY=0
ABORT_NOW=0
ABORT_REASON="manual abort"
ALLOW_DROP_PREFIX=${SUPERVISE_ALLOW_DROP_PREFIX:-}
BUILD_SLOTS=${M_BUILD_SLOTS-m-build-es,m-build-cand,m-build-base}
CAND_LABEL=${M_CAND_LABEL:-}
BASE_LABEL=${M_BASE_LABEL:-}

log() { printf '[supervise-m %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }

while [ $# -gt 0 ]; do
  arg=$1
  case "$arg" in
    --stage) STAGE=${2:?}; shift 2 ;;
    --stage=*) STAGE=${arg#*=}; shift ;;
    --out) OUT=${2:?}; shift 2 ;;
    --out=*) OUT=${arg#*=}; shift ;;
    --source) SOURCE=${2:?}; shift 2 ;;
    --source=*) SOURCE=${arg#*=}; shift ;;
    --prefix) S3_PREFIX=${2:?}; shift 2 ;;
    --prefix=*) S3_PREFIX=${arg#*=}; shift ;;
    --zone) ZONE=${2:?}; shift 2 ;;
    --zone=*) ZONE=${arg#*=}; shift ;;
    --hosts-file) HOSTS_FILE=${2:?}; shift 2 ;;
    --hosts-file=*) HOSTS_FILE=${arg#*=}; shift ;;
    --key-file) KEY_FILE=${2:?}; shift 2 ;;
    --key-file=*) KEY_FILE=${arg#*=}; shift ;;
    --skip-key-push) SKIP_KEY_PUSH=1; shift ;;
    --poll-s) POLL_S=${2:?}; shift 2 ;;
    --poll-s=*) POLL_S=${arg#*=}; shift ;;
    --sync-wait-max-s) SYNC_WAIT_MAX_S=${2:?}; shift 2 ;;
    --sync-wait-max-s=*) SYNC_WAIT_MAX_S=${arg#*=}; shift ;;
    --replica-fallback-s) REPLICA_FALLBACK_S=${2:?}; shift 2 ;;
    --replica-fallback-s=*) REPLICA_FALLBACK_S=${arg#*=}; shift ;;
    --go-lead-s) GO_LEAD_S=${2:?}; shift 2 ;;
    --go-lead-s=*) GO_LEAD_S=${arg#*=}; shift ;;
    --key-push-timeout-s) KEY_PUSH_TIMEOUT_S=${2:?}; shift 2 ;;
    --key-push-timeout-s=*) KEY_PUSH_TIMEOUT_S=${arg#*=}; shift ;;
    --since) SINCE=${2:?}; shift 2 ;;
    --since=*) SINCE=${arg#*=}; shift ;;
    --max-wait-s) MAX_WAIT_S=${2:?}; shift 2 ;;
    --max-wait-s=*) MAX_WAIT_S=${arg#*=}; shift ;;
    --ssh-cmd) SSH_CMD=${2:?}; shift 2 ;;
    --ssh-cmd=*) SSH_CMD=${arg#*=}; shift ;;
    --meta) META_FILE=${2:?}; shift 2 ;;
    --meta=*) META_FILE=${arg#*=}; shift ;;
    --indexing-dir) INDEXING_DIR=${2:?}; shift 2 ;;
    --indexing-dir=*) INDEXING_DIR=${arg#*=}; shift ;;
    --abort-now) ABORT_NOW=1; shift ;;
    --abort-reason) ABORT_REASON=${2:?}; shift 2 ;;
    --abort-reason=*) ABORT_REASON=${arg#*=}; shift ;;
    --build-slots) BUILD_SLOTS=${2:?}; shift 2 ;;
    --build-slots=*) BUILD_SLOTS=${arg#*=}; shift ;;
    --cand-label) CAND_LABEL=${2:?}; shift 2 ;;
    --cand-label=*) CAND_LABEL=${arg#*=}; shift ;;
    --base-label) BASE_LABEL=${2:?}; shift 2 ;;
    --base-label=*) BASE_LABEL=${arg#*=}; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $arg" ;;
  esac
done

case "$STAGE" in 0|1) ;; *) die "--stage must be 0 or 1 (got $STAGE)" ;; esac
[ -n "$OUT" ] || die "--out=<dir> is required"
[[ "$ZONE" =~ ^fr-par-[123]$ ]] || die "invalid zone: $ZONE"
for n in POLL_S SYNC_WAIT_MAX_S REPLICA_FALLBACK_S GO_LEAD_S KEY_PUSH_TIMEOUT_S MAX_WAIT_S; do
  [[ "${!n}" =~ ^[0-9]+$ ]] || die "$n must be a non-negative integer"
done
[ -n "$SINCE" ] || SINCE=$(date -u -d '10 minutes ago' +%Y-%m-%dT%H:%M:%SZ)

mkdir -p "$OUT"
STAGE0_SLOTS=()
_seen_bs=,
for _bs in ${BUILD_SLOTS//,/ }; do
  case "$_bs" in
    m-build-es|m-build-cand|m-build-base|m-build-w1|m-build-w8|m-build-w30|rh-8fbb13c-w1|rh-8fbb13c-w8|rh-8fbb13c-w30) ;;
    *) die "invalid builder slot '$_bs' in --build-slots='$BUILD_SLOTS' (allowed: m-build-es,m-build-cand,m-build-base,m-build-w1,m-build-w8,m-build-w30,rh-8fbb13c-w1,rh-8fbb13c-w8,rh-8fbb13c-w30)" ;;
  esac
  case "$_seen_bs" in
    *",$_bs,"*) die "duplicate builder slot '$_bs' in --build-slots='$BUILD_SLOTS'" ;;
  esac
  _seen_bs="$_seen_bs$_bs,"
  STAGE0_SLOTS+=("$_bs")
done
[ "${#STAGE0_SLOTS[@]}" -gt 0 ] || die "--build-slots must select at least one builder slot"
SYNC_SLOTS=(m-es m-cand-a m-cand-b m-base)
STAGE1_SLOTS=(m-es m-cand-a m-cand-b m-base m-g1)
if [ "$STAGE" = 0 ]; then
  SLOTS=("${STAGE0_SLOTS[@]}")
else
  SLOTS=("${STAGE1_SLOTS[@]}")
fi

slot_flavor() {
  case "$1" in m-build-*|rh-8fbb13c-w1|rh-8fbb13c-w8|rh-8fbb13c-w30) printf 'PRO2-L\n' ;; *) printf 'BASIC3-X4C-16G\n' ;; esac
}
slot_disk_gb() {
  case "$1" in m-build-*|rh-8fbb13c-w1|rh-8fbb13c-w8|rh-8fbb13c-w30) printf '150\n' ;; *) printf '100\n' ;; esac
}

LOCAL_ROOT=
S5CMD=
S3_BUCKET=
setup_source() {
  if [ "$DRY" = 1 ]; then return 0; fi
  case "$SOURCE" in
    local:*)
      LOCAL_ROOT=${SOURCE#local:}
      mkdir -p "$LOCAL_ROOT/results" "$LOCAL_ROOT/sync" "$LOCAL_ROOT/snap/parts"
      log "source: local ($LOCAL_ROOT)"
      ;;
    ''|s3*)
      if [ -z "${AWS_ACCESS_KEY_ID:-}" ] && [ -s /etc/bench/s3.env ]; then
        # shellcheck disable=SC1091
        . /etc/bench/s3.env
      fi
      if [ -z "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${BENCH_S3_ACCESS_KEY:-}" ] && [ -n "${BENCH_S3_SECRET_KEY:-}" ]; then
        export AWS_ACCESS_KEY_ID=$BENCH_S3_ACCESS_KEY AWS_SECRET_ACCESS_KEY=$BENCH_S3_SECRET_KEY
        export AWS_REGION=$S3_REGION AWS_DEFAULT_REGION=$S3_REGION
      fi
      [ -n "${BENCH_S3_BUCKET:-}" ] || die "BENCH_S3_BUCKET missing"
      S3_BUCKET=$BENCH_S3_BUCKET
      S5CMD=$(command -v s5cmd || true)
      [ -n "$S5CMD" ] || die "s5cmd not found in PATH"
      log "source: s3://$S3_BUCKET/$S3_PREFIX/"
      ;;
    *) die "invalid --source: $SOURCE (expected local:<dir> or s3)" ;;
  esac
}

store_put() {
  local src=$1 rel=$2
  if [ -n "$LOCAL_ROOT" ]; then
    mkdir -p -- "$(dirname -- "$LOCAL_ROOT/$rel")"
    cp -f -- "$src" "$LOCAL_ROOT/$rel.part"
    mv -f -- "$LOCAL_ROOT/$rel.part" "$LOCAL_ROOT/$rel"
    return 0
  fi
  timeout 60 "$S5CMD" --endpoint-url "$S3_ENDPOINT" cp "$src" "s3://$S3_BUCKET/$S3_PREFIX/$rel" >/dev/null
}

store_get() {
  local rel=$1 dest=$2
  if [ -n "$LOCAL_ROOT" ]; then
    [ -s "$LOCAL_ROOT/$rel" ] || return 1
    cp -f -- "$LOCAL_ROOT/$rel" "$dest"
    return 0
  fi
  timeout 60 "$S5CMD" --endpoint-url "$S3_ENDPOINT" cp "s3://$S3_BUCKET/$S3_PREFIX/$rel" "$dest" >/dev/null 2>&1
}

store_list_slot() {
  local slot=$1
  if [ -n "$LOCAL_ROOT" ]; then
    ls -1 "$LOCAL_ROOT/results/$slot" 2>/dev/null || true
    return 0
  fi
  timeout 60 "$S5CMD" --endpoint-url "$S3_ENDPOINT" ls "s3://$S3_BUCKET/$S3_PREFIX/results/$slot/" 2>/dev/null \
    | awk '{n=$NF; sub(/^.*\//, "", n); if (n != "") print n}' || true
}

write_abort() {
  local reason=$1 f=$OUT/ABORT.json
  jq -nc --arg reason "$reason" --arg at "$(date -u +%FT%TZ)" \
    '{marker:"ABORT", reason:$reason, at:$at}' > "$f"
  store_put "$f" "sync/ABORT.json" || log "WARNING: failed to upload sync/ABORT.json"
  log "ABORT.json published: $reason"
}

write_go() {
  local start_epoch=$1
  shift
  local f=$OUT/GO.json
  local slots_json
  slots_json=$(printf '%s\n' "$@" | jq -Rsc 'split("\n") | map(select(length > 0))')
  jq -nc --argjson startEpoch "$start_epoch" --arg at "$(date -u +%FT%TZ)" --argjson slots "$slots_json" \
    '{marker:"GO", startEpoch:$startEpoch, at:$at, slots:$slots}' > "$f"
  store_put "$f" "sync/GO.json" || die "failed to upload sync/GO.json"
  log "GO.json published: startEpoch=$start_epoch slots=$*"
}

validate_drop_path() {
  local p=$1
  if [ -n "$ALLOW_DROP_PREFIX" ]; then
    [[ "$p" == "$ALLOW_DROP_PREFIX"/replay-drop.* ]] && [[ "$p" != *".."* ]] && [[ "$p" =~ ^[A-Za-z0-9._/-]+$ ]]
    return $?
  fi
  [[ "$p" =~ ^/dev/shm/replay-drop\.[A-Za-z0-9]{6}$ ]]
}

# Push replay.key to one VM via SSH stdin + atomic rename into its validated tmpfs drop dir.
push_key_one_slot() {
  local slot=$1
  local entry ip user port ssh_key target line drop_path deadline
  entry=$(jq -c --arg s "$slot" '.[$s] // empty' "$HOSTS_FILE")
  if [ -z "$entry" ]; then
    log "key push [$slot]: no host entry in $HOSTS_FILE"
    return 1
  fi
  ip=$(jq -r '.ip // empty' <<< "$entry")
  user=$(jq -r '.user // "ubuntu"' <<< "$entry")
  port=$(jq -r '.port // 22' <<< "$entry")
  ssh_key=$(jq -r '.ssh_key // empty' <<< "$entry")
  [ -n "$ip" ] || { log "key push [$slot]: missing ip"; return 1; }
  target="$user@$ip"

  local -a ssh_opts=(-p "$port" -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new)
  [ -n "$ssh_key" ] && ssh_opts+=(-i "$ssh_key")

  deadline=$(( $(date -u +%s) + KEY_PUSH_TIMEOUT_S ))
  drop_path=
  while [ "$(date -u +%s)" -lt "$deadline" ]; do
    line=$(timeout 20 "$SSH_CMD" "${ssh_opts[@]}" "$target" "journalctl -t run-j -n 100 --no-pager -o cat" 2>/dev/null \
      | grep -oE 'REPLAY_KEY_WAITING path=[^[:space:]]+' | tail -1 || true)
    if [ -n "$line" ]; then
      drop_path=${line#REPLAY_KEY_WAITING path=}
      if ! validate_drop_path "$drop_path"; then
        log "key push [$slot]: REFUSED invalid drop path: $drop_path"
        return 1
      fi
      break
    fi
    sleep 2
  done
  [ -n "$drop_path" ] || { log "key push [$slot]: timed out waiting for REPLAY_KEY_WAITING"; return 1; }

  # Stream key over stdin ONLY (never argv, never shell interpolation); atomic write + chmod 600 + mv.
  local remote_cmd
  printf -v remote_cmd \
    'set -eu; d=%q; [ -d "$d" ] && [ ! -L "$d" ]; tmp=$(mktemp "$d/.replay.key.XXXXXX"); trap "rm -f -- \"\$tmp\"" EXIT; umask 077; cat > "$tmp"; chmod 600 "$tmp"; mv -f -- "$tmp" "$d/replay.key"; trap - EXIT' \
    "$drop_path"
  if timeout 30 "$SSH_CMD" "${ssh_opts[@]}" "$target" "$remote_cmd" < "$KEY_FILE"; then
    log "key push [$slot]: replay.key delivered atomically to $drop_path"
    return 0
  fi
  log "key push [$slot]: SSH stdin delivery failed"
  return 1
}

push_keys_parallel() {
  if [ "$STAGE" != 1 ] || [ "$SKIP_KEY_PUSH" = 1 ]; then
    log "parallel SSH key push skipped (stage=$STAGE, skip=$SKIP_KEY_PUSH)"
    return 0
  fi
  [ -n "$HOSTS_FILE" ] && [ -s "$HOSTS_FILE" ] || die "--hosts-file is required for Stage 1 key push"
  [ -n "$KEY_FILE" ] && [ -s "$KEY_FILE" ] || die "--key-file is required for Stage 1 key push"
  local mode
  mode=$(stat -c %a -- "$KEY_FILE" 2>/dev/null || echo "")
  [ "$mode" = 600 ] || die "--key-file must be mode 600 (got $mode)"
  local key_ok
  key_ok=$(tr -d '[:space:]' < "$KEY_FILE")
  [[ "$key_ok" =~ ^[0-9a-fA-F]{64}$ ]] || die "--key-file must contain 64 hex characters"
  unset key_ok

  log "starting parallel SSH key push for ${#SLOTS[@]} serving slots"
  local slot pid rc=0
  local -A pids=()
  for slot in "${SLOTS[@]}"; do
    push_key_one_slot "$slot" &
    pids[$slot]=$!
  done
  for slot in "${SLOTS[@]}"; do
    if ! wait "${pids[$slot]}"; then
      log "key push FAILED for $slot"
      rc=1
    fi
  done
  return "$rc"
}

merge_snap_manifest() {
  local parts_dir=$OUT/snap-parts
  mkdir -p "$parts_dir"
  local slot part_files=() part_prefix part_base
  for slot in "${STAGE0_SLOTS[@]}"; do
    if store_get "snap/parts/$slot.json" "$parts_dir/$slot.json"; then
      part_prefix=$(jq -r '.prefix // empty' "$parts_dir/$slot.json" 2>/dev/null || true)
      part_base=$(jq -r '.base_path // empty' "$parts_dir/$slot.json" 2>/dev/null || true)
      if [ -n "$part_prefix" ] && [ "$part_prefix" != "$S3_PREFIX" ]; then
        log "ERROR: snap-manifest part for $slot belongs to prefix '$part_prefix' (expected '$S3_PREFIX'); refusing to merge"
        return 1
      fi
      if [ -n "$part_base" ] && [[ "$part_base" != "${S3_PREFIX}/snap/"* ]]; then
        if [ -n "$part_prefix" ]; then
          log "ERROR: snap-manifest part for $slot has non-namespaced base_path '$part_base' (expected under '${S3_PREFIX}/snap/'); refusing to merge"
          return 1
        fi
        log "WARNING: legacy snap-manifest part for $slot has non-namespaced base_path '$part_base' (expected under '${S3_PREFIX}/snap/')"
      fi
      part_files+=("$parts_dir/$slot.json")
    else
      log "WARNING: missing snap-manifest part for $slot"
    fi
  done
  [ "${#part_files[@]}" -gt 0 ] || return 1
  jq -s --arg prefix "$S3_PREFIX" --arg at "$(date -u +%FT%TZ)" \
    --arg cand_label "$CAND_LABEL" --arg base_label "$BASE_LABEL" \
    '{schema:"campaign-v1/snap-manifest", prefix:$prefix, generatedAt:$at,
      verdict:(if (length > 0 and all(.[]; .ok == true and (.bulk_ok // .ok) == true)) then "PASS" else "FAIL" end),
      parts:(map({(.engine): .}) | add),
      builders:map({
        slot, engine,
        display_label:(.display_label // .indexing.display_label // (
          if .engine == "surch-candidate" and $cand_label != "" then $cand_label
          elif .engine == "surch-baseline" and $base_label != "" then $base_label
          elif .engine == "surch-w1" then "M3 1w"
          elif .engine == "surch-w8" then "M3 8w"
          elif .engine == "surch-w30" then "M3 30w"
          else null end)),
        prefix:(.prefix // null), snap_subdir, snap_name, base_path, image,
        docs,
        expected:(.expected // .indexing.expected // null),
        count_match:(.count_match // .indexing.count_match // null),
        data_loss_docs:(.data_loss_docs // .indexing.data_loss_docs // null),
        failed_subchunks:(.failed_subchunks // .indexing.failed_subchunks // null),
        http_429_count:(.http_429_count // .indexing.http_429_count // null),
        ooops_count:(.ooops_count // .indexing.ooops_count // null),
        connection_timeouts:(.connection_timeouts // .indexing.connection_timeouts // null),
        bytes, snapshot_wall_s, ok,
        bulk_ok:(.bulk_ok // .ok),
        verdict:(.verdict // (if (.ok == true and (.bulk_ok // .ok) == true) then "PASS" else "FAIL" end)),
        bulk_fail_reasons:(.bulk_fail_reasons // .indexing.bulk_fail_reasons // [])
      }),
      indexing:map(.indexing)}' \
    "${part_files[@]}" > "$OUT/snap-manifest.json"
  local overall_verdict
  overall_verdict=$(jq -r '.verdict' "$OUT/snap-manifest.json" 2>/dev/null || echo FAIL)
  while IFS= read -r summary_line; do
    [ -n "$summary_line" ] && log "$summary_line"
  done < <(jq -r '.builders[] | "builder \(.slot) (\(.display_label // .engine)): verdict=\(.verdict) bulk_ok=\(.bulk_ok) docs=\(.docs // "null") expected=\(.expected // "null") data_loss_docs=\(.data_loss_docs // "null") failed_subchunks=\(.failed_subchunks // "null") reasons=\(.bulk_fail_reasons | @json)"' "$OUT/snap-manifest.json")
  if [ "$overall_verdict" != PASS ]; then
    log "ERROR: Stage 0 builder verdict=FAIL (one or more builders failed bulk_ok/data_loss/count gate)"
  else
    log "Stage 0 builder verdict=PASS (${#part_files[@]} parts)"
  fi
  store_put "$OUT/snap-manifest.json" "snap/snap-manifest.json" \
    && log "snap-manifest.json merged and uploaded (${#part_files[@]} parts, verdict=$overall_verdict)" \
    || log "WARNING: failed to upload snap/snap-manifest.json"
}

collect_one_slot() {
  local slot=$1
  local expect_host="bench-engine-2026-12-$slot"
  if [ -n "$HOSTS_FILE" ] && [ -s "$HOSTS_FILE" ]; then
    local h
    h=$(jq -r --arg s "$slot" '.[$s].host // empty' "$HOSTS_FILE" 2>/dev/null || true)
    [ -n "$h" ] && expect_host=$h
  fi
  local -a c_args=(j --slot "$slot" --out "$OUT/collected" --since "$SINCE" --expect-host "$expect_host" --once)
  [ -n "$SOURCE" ] && c_args+=(--source "$SOURCE")
  S3_PREFIX="$S3_PREFIX" BENCH_ZONE="$ZONE" bash "$S_DIR/collect.sh" "${c_args[@]}"
}

find_slot_file() {
  local slot=$1 filename=$2 found
  local dir="$OUT/collected/$slot"
  [ -d "$dir" ] || return 1
  found=$(find "$dir" -maxdepth 3 -type f -name "$filename" | head -1)
  [ -n "$found" ] || return 1
  printf '%s\n' "$found"
}

maybe_decompress_ndjson() {
  local src=$1 out_dir=$2 label=$3
  if [ -z "$src" ]; then return 0; fi
  case "$src" in
    *.zst)
      mkdir -p "$out_dir"
      local dest="$out_dir/$label.ndjson"
      zstd -d -q -f "$src" -o "$dest" || die "failed to decompress $src"
      printf '%s\n' "$dest"
      ;;
    *) printf '%s\n' "$src" ;;
  esac
}

run_local_report() {
  [ "$STAGE" = 1 ] || return 0
  local es_f cand_f cand_b_f base_f g1_es g1_cand g1_base abba_cand abba_base abba_base_2 abba_cand_2
  local tmp_dir="$OUT/.report-tmp"
  rm -rf "$tmp_dir"
  es_f=$(find_slot_file m-es 'per-req-hashes.ndjson.zst' || find_slot_file m-es 'per-req-hashes.ndjson' || find_slot_file m-es 'es.ndjson' || true)
  cand_f=$(find_slot_file m-cand-a 'per-req-hashes.ndjson.zst' || find_slot_file m-cand-a 'per-req-hashes.ndjson' || find_slot_file m-cand-a 'surch-candidate.ndjson' || true)
  cand_b_f=$(find_slot_file m-cand-b 'per-req-hashes.ndjson.zst' || find_slot_file m-cand-b 'per-req-hashes.ndjson' || find_slot_file m-cand-b 'surch-candidate.ndjson' || true)
  base_f=$(find_slot_file m-base 'per-req-hashes.ndjson.zst' || find_slot_file m-base 'per-req-hashes.ndjson' || find_slot_file m-base 'surch-baseline.ndjson' || true)
  g1_es=$(find_slot_file m-g1 'per-req-hashes-g1-es.ndjson.zst' || true)
  g1_cand=$(find_slot_file m-g1 'per-req-hashes-g1-surch-candidate.ndjson.zst' || true)
  g1_base=$(find_slot_file m-g1 'per-req-hashes-g1-surch-baseline.ndjson.zst' || true)
  abba_cand=$(find_slot_file m-g1 'per-req-hashes-abba-p1-surch-candidate.ndjson.zst' || true)
  abba_base=$(find_slot_file m-g1 'per-req-hashes-abba-p2-surch-baseline.ndjson.zst' || true)
  abba_base_2=$(find_slot_file m-g1 'per-req-hashes-abba-p3-surch-baseline.ndjson.zst' || true)
  abba_cand_2=$(find_slot_file m-g1 'per-req-hashes-abba-p4-surch-candidate.ndjson.zst' || true)

  if [ -z "$es_f" ] || [ -z "$cand_f" ]; then
    log "local replay-report skipped: missing required es or cand-a hash records"
    return 1
  fi

  local abba_count=0
  [ -n "$abba_cand" ] && abba_count=$(( abba_count + 1 ))
  [ -n "$abba_base" ] && abba_count=$(( abba_count + 1 ))
  [ -n "$abba_base_2" ] && abba_count=$(( abba_count + 1 ))
  [ -n "$abba_cand_2" ] && abba_count=$(( abba_count + 1 ))
  if [ "$abba_count" -gt 0 ] && [ "$abba_count" -lt 4 ]; then
    log "WARNING: incomplete ABBA set collected from m-g1 ($abba_count/4 passes)"
  fi

  es_f=$(maybe_decompress_ndjson "$es_f" "$tmp_dir" es)
  cand_f=$(maybe_decompress_ndjson "$cand_f" "$tmp_dir" candidate)
  cand_b_f=$(maybe_decompress_ndjson "$cand_b_f" "$tmp_dir" candidate-replica)
  base_f=$(maybe_decompress_ndjson "$base_f" "$tmp_dir" baseline)
  g1_es=$(maybe_decompress_ndjson "$g1_es" "$tmp_dir" g1-es)
  g1_cand=$(maybe_decompress_ndjson "$g1_cand" "$tmp_dir" g1-candidate)
  g1_base=$(maybe_decompress_ndjson "$g1_base" "$tmp_dir" g1-baseline)
  abba_cand=$(maybe_decompress_ndjson "$abba_cand" "$tmp_dir" abba-candidate)
  abba_base=$(maybe_decompress_ndjson "$abba_base" "$tmp_dir" abba-baseline)
  abba_base_2=$(maybe_decompress_ndjson "$abba_base_2" "$tmp_dir" abba-baseline-2)
  abba_cand_2=$(maybe_decompress_ndjson "$abba_cand_2" "$tmp_dir" abba-candidate-2)

  local -a rep_args=(
    --es "$es_f"
    --candidate "$cand_f"
    --out-json "$OUT/summary.json"
    --out-md "$OUT/summary.md"
  )
  [ -n "$cand_b_f" ] && rep_args+=(--candidate-replica "$cand_b_f")
  [ -n "$base_f" ] && rep_args+=(--baseline "$base_f")
  [ -n "$g1_es" ] && rep_args+=(--g1-es "$g1_es")
  [ -n "$g1_cand" ] && rep_args+=(--g1-candidate "$g1_cand")
  [ -n "$g1_base" ] && rep_args+=(--g1-baseline "$g1_base")
  [ -n "$abba_cand" ] && rep_args+=(--abba-candidate "$abba_cand")
  [ -n "$abba_base" ] && rep_args+=(--abba-baseline "$abba_base")
  [ -n "$abba_base_2" ] && rep_args+=(--abba-baseline-2 "$abba_base_2")
  [ -n "$abba_cand_2" ] && rep_args+=(--abba-candidate-2 "$abba_cand_2")
  [ -n "$META_FILE" ] && [ -s "$META_FILE" ] && rep_args+=(--meta "$META_FILE")
  local eff_indexing_dir=$INDEXING_DIR
  if [ -z "$eff_indexing_dir" ]; then
    if [ -s "$OUT/snap-manifest.json" ]; then
      eff_indexing_dir="$tmp_dir/indexing"
      mkdir -p "$eff_indexing_dir"
      cp -f -- "$OUT/snap-manifest.json" "$eff_indexing_dir/snap-manifest.json"
    elif [ -d "$OUT/collected" ]; then
      local -a idx_found=()
      mapfile -t idx_found < <(find "$OUT/collected" -maxdepth 4 -type f \( -name 'indexing-*.json' -o -name 'snap-manifest-part.json' \) 2>/dev/null || true)
      if [ "${#idx_found[@]}" -gt 0 ]; then
        eff_indexing_dir="$tmp_dir/indexing"
        mkdir -p "$eff_indexing_dir"
        cp -f -- "${idx_found[@]}" "$eff_indexing_dir/"
      fi
    fi
  fi
  [ -n "$eff_indexing_dir" ] && [ -d "$eff_indexing_dir" ] && rep_args+=(--indexing-dir "$eff_indexing_dir")

  local rep_cmd=${SUPERVISE_REPORT_CMD:-} rc=0
  if [ -n "$rep_cmd" ]; then
    log "running custom report command: $rep_cmd"
    $rep_cmd "${rep_args[@]}" || rc=$?
  else
    log "running replay-report.mjs"
    node "$S_DIR/replay-report.mjs" "${rep_args[@]}" || rc=$?
  fi
  rm -rf "$tmp_dir"
  if [ "$rc" -ne 0 ]; then
    log "local report command failed (rc=$rc)"
    return "$rc"
  fi
  log "local report written: $OUT/summary.json and $OUT/summary.md"
  return 0
}

write_batched_destroy_order() {
  local status_map_ref=$1
  local aborted=$2
  local order="$OUT/destroy-order-m-fleet.md"
  local at slot flavor disk marker complete slot_disp dlabel
  at=$(date -u +%FT%TZ)
  {
    printf '# Batched Destruction Order — Run M Fleet (Stage %s)\n\n' "$STAGE"
    printf -- '- Issued (UTC): %s\n' "$at"
    printf -- '- Prefix: `%s`\n' "$S3_PREFIX"
    printf -- '- Zone: `%s`\n' "$ZONE"
    printf -- '- Aborted: %s\n\n' "$aborted"
    printf '## Channel (revue R10, REDESIGN.md §4)\n\n'
    printf '1. matchid sends this SINGLE batched order to the k8s session to destroy all Stage %s VMs together.\n' "$STAGE"
    printf '2. k8s deletes every server below with `with-volumes=all` and `with-ip=true` and returns empty listings.\n'
    printf '3. Verify receipt within 30 min of this order.\n\n'
    printf '## Resources to destroy\n\n'
    printf '| Slot | Server | Flavor | Disk | Zone | Marker | Builder verdict | Evidence complete |\n'
    printf '|---|---|---|---|---|---|---|---|\n'
    for slot in "${SLOTS[@]}"; do
      flavor=$(slot_flavor "$slot")
      disk="$(slot_disk_gb "$slot") GB sbs_5k"
      marker=$(jq -r --arg s "$slot" '.[$s].marker // "NONE"' <<< "$status_map_ref")
      complete=$(jq -r --arg s "$slot" '.[$s].evidence_complete // "no"' <<< "$status_map_ref")
      bverdict="-"
      slot_disp="$slot"
      if [ "$STAGE" = 0 ] && [ -s "$OUT/snap-manifest.json" ]; then
        bverdict=$(jq -r --arg s "$slot" '(.builders[] | select(.slot == $s) | if .verdict == "PASS" then "PASS" else "FAIL (\((.bulk_fail_reasons // []) | join(",")))" end) // "MISSING"' "$OUT/snap-manifest.json" 2>/dev/null || echo "-")
        dlabel=$(jq -r --arg s "$slot" '(.builders[] | select(.slot == $s) | .display_label // empty) // empty' "$OUT/snap-manifest.json" 2>/dev/null || true)
        [ -n "$dlabel" ] && slot_disp="$slot ($dlabel)"
      fi
      printf '| `%s` | `bench-engine-2026-12-%s` | %s | %s | `%s` | `%s` | %s | %s |\n' \
        "$slot_disp" "$slot" "$flavor" "$disk" "$ZONE" "$marker" "$bverdict" "$complete"
    done
    printf '\nThen confirm empty listings in project `tests`, zone `%s`:\n\n' "$ZONE"
    printf '```bash\n'
    printf 'scw instance server list zone=%s project-id=<tests> name=bench-engine-2026-12-m\n' "$ZONE"
    printf 'scw instance ip list zone=%s project-id=<tests>\n' "$ZONE"
    printf 'scw block volume list zone=%s project-id=<tests>\n' "$ZONE"
    printf 'scw instance volume list zone=%s project-id=<tests>\n' "$ZONE"
    printf 'scw block snapshot list zone=%s project-id=<tests>\n' "$ZONE"
    printf '```\n'
  } > "$order"
  log "batched destroy order written: $order"
}

if [ "$DRY" = 1 ]; then
  log "DRY supervise-m: stage=$STAGE slots=(${SLOTS[*]}) prefix=$S3_PREFIX zone=$ZONE poll=${POLL_S}s sync_wait_max=${SYNC_WAIT_MAX_S}s replica_fallback=${REPLICA_FALLBACK_S}s go_lead=${GO_LEAD_S}s"
  exit 0
fi

setup_source

if [ "$ABORT_NOW" = 1 ]; then
  write_abort "$ABORT_REASON"
  empty_status='{}'
  write_batched_destroy_order "$empty_status" yes
  exit 0
fi

# Parallel SSH key push for Stage 1 serving VMs.
if [ "$STAGE" = 1 ] && [ "$SKIP_KEY_PUSH" = 0 ]; then
  if ! push_keys_parallel; then
    write_abort "parallel SSH key push failed"
    empty_status='{}'
    write_batched_destroy_order "$empty_status" yes
    exit 1
  fi
fi

# Main polling loop: READY -> GO barrier (Stage 1), abort handling, streaming collect.
declare -A READY=() DONE=() MARKER=() COMPLETE=()
FIRST_READY_TS=0
GO_SENT=0
ABORTED=0
ABORT_MSG=
DEADLINE=$(( $(date -u +%s) + MAX_WAIT_S ))

while :; do
  now=$(date -u +%s)

  for slot in "${SLOTS[@]}"; do
    [ "${DONE[$slot]:-0}" = 1 ] && continue
    listing=$(store_list_slot "$slot")
    if [ "$STAGE" = 1 ] && [ "${READY[$slot]:-0}" != 1 ] && printf '%s\n' "$listing" | grep -qxF READY.json; then
      READY[$slot]=1
      [ "$FIRST_READY_TS" = 0 ] && FIRST_READY_TS=$now
      log "READY detected for slot $slot"
    fi
    if printf '%s\n' "$listing" | grep -qxE '(DONE|PARTIAL)\.json'; then
      m="PARTIAL"
      printf '%s\n' "$listing" | grep -qxF DONE.json && m="DONE"
      if collect_one_slot "$slot"; then
        DONE[$slot]=1
        MARKER[$slot]=$m
        if [ "$m" = DONE ]; then COMPLETE[$slot]=yes; else COMPLETE[$slot]=no; fi
        log "collected slot $slot (marker=$m)"
        # Pre-barrier failure on critical sync slot -> abort immediately.
        if [ "$STAGE" = 1 ] && [ "$GO_SENT" = 0 ] && [ "$m" = PARTIAL ]; then
          if [ "$slot" = m-es ] || [ "$slot" = m-cand-a ]; then
            ABORTED=1
            ABORT_MSG="$slot failed pre-barrier ($m)"
            write_abort "$ABORT_MSG"
          fi
        fi
        # Mid-run failure on m-es -> abort.
        if [ "$STAGE" = 1 ] && [ "$GO_SENT" = 1 ] && [ "$slot" = m-es ] && [ "$m" = PARTIAL ]; then
          ABORTED=1
          ABORT_MSG="m-es failed mid-run (PARTIAL)"
          write_abort "$ABORT_MSG"
        fi
      fi
    fi
  done

  # Stage 1 READY -> GO barrier logic.
  if [ "$STAGE" = 1 ] && [ "$GO_SENT" = 0 ] && [ "$ABORTED" = 0 ]; then
    sync_ready_count=0
    ready_list=()
    for s in "${SYNC_SLOTS[@]}"; do
      if [ "${READY[$s]:-0}" = 1 ]; then
        sync_ready_count=$((sync_ready_count + 1))
        ready_list+=("$s")
      fi
    done
    if [ "$sync_ready_count" -eq "${#SYNC_SLOTS[@]}" ]; then
      write_go "$(( now + GO_LEAD_S ))" "${SYNC_SLOTS[@]}"
      GO_SENT=1
    elif [ "$FIRST_READY_TS" -gt 0 ]; then
      elapsed=$(( now - FIRST_READY_TS ))
      # Late replica fallback: if ONLY m-cand-b is missing after REPLICA_FALLBACK_S, release the other 3.
      if [ "$elapsed" -ge "$REPLICA_FALLBACK_S" ] \
         && [ "${READY[m-es]:-0}" = 1 ] && [ "${READY[m-cand-a]:-0}" = 1 ] && [ "${READY[m-base]:-0}" = 1 ] \
         && [ "${READY[m-cand-b]:-0}" != 1 ]; then
        log "WARNING: m-cand-b late after ${elapsed}s; releasing GO.json for m-es, m-cand-a, m-base (fallback to m-g1 ABBA)"
        write_go "$(( now + GO_LEAD_S ))" m-es m-cand-a m-base
        GO_SENT=1
      elif [ "$elapsed" -ge "$SYNC_WAIT_MAX_S" ]; then
        ABORTED=1
        ABORT_MSG="sync barrier timeout after ${elapsed}s (ready: ${ready_list[*]:-none})"
        write_abort "$ABORT_MSG"
      fi
    fi
  fi

  # Check if all slots are done.
  done_count=0
  for slot in "${SLOTS[@]}"; do
    [ "${DONE[$slot]:-0}" = 1 ] && done_count=$((done_count + 1))
  done
  if [ "$done_count" -eq "${#SLOTS[@]}" ]; then
    log "all $done_count slot(s) collected for stage $STAGE"
    break
  fi
  if [ "$ABORTED" = 1 ]; then
    log "abort triggered ($ABORT_MSG); stopping poll loop"
    break
  fi
  if [ "$now" -ge "$DEADLINE" ]; then
    log "max wait (${MAX_WAIT_S}s) reached; $done_count/${#SLOTS[@]} collected"
    break
  fi
  if [ "$POLL_S" -gt 0 ]; then
    sleep "$POLL_S"
  fi
done

# Build status map JSON for destroy order.
status_tmp=$OUT/.fleet-status.jsonl
: > "$status_tmp"
for slot in "${SLOTS[@]}"; do
  jq -nc --arg slot "$slot" --arg marker "${MARKER[$slot]:-NONE}" --arg complete "${COMPLETE[$slot]:-no}" \
    '{slot:$slot, marker:$marker, evidence_complete:$complete}' >> "$status_tmp"
done
STATUS_JSON=$(jq -s 'map({(.slot): {marker:.marker, evidence_complete:.evidence_complete}}) | add // {}' "$status_tmp")
rm -f "$status_tmp"

if [ "$STAGE" = 0 ] && [ "$ABORTED" = 0 ]; then
  merge_snap_manifest || log "WARNING: snap-manifest merge incomplete"
fi

REPORT_RC=0
if [ "$STAGE" = 1 ] && [ "$ABORTED" = 0 ]; then
  run_local_report || REPORT_RC=$?
fi

write_batched_destroy_order "$STATUS_JSON" "$([ "$ABORTED" = 1 ] && echo yes || echo no)"

if [ "$ABORTED" = 1 ]; then
  exit 2
fi
if [ "$REPORT_RC" -ne 0 ]; then
  log "WARNING: local replay-report returned non-zero ($REPORT_RC)"
fi
exit 0
