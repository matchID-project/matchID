#!/usr/bin/env bash
if [[ ${BENCH_PROFILE:-} == reframe ]]; then
  exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/rehearse.mjs" --data-path "$@"
fi
# dataprep-surch.rehearsal.sh — ready-to-run kiri rehearsal for a candidate surch
# image against the REAL matchID deces_dataprep recipe on tmp/dataprep-sample/.
#
# Usage:
#   ./packages/engine-bench/campaign/dataprep-surch.rehearsal.sh <surch-image-ref> [options]
#
# Options:
#   --out=<dir>               Output dir (default: <worktree>/tmp/rehearse-dataprep-surch/<ts>)
#   --sample=<dir>            Sample dir (default: <worktree>/tmp/dataprep-sample)
#   --backend-image=<ref>     Backend image (default: matchid/matchid-backend:0.4.0-300ef7)
#   --proxy-image=<ref>       Node image for proxy & volume stats (default: node:24-bookworm-slim)
#   --chown-image=<ref>       Image for chown 65532:65532 /data (default: alpine:3, fallback proxy image)
#   --count-interval-s=<n>    Seconds between the two _count checks (default: 60)
#   --cpu-interval-s=<n>      Bucket seconds for CPU-per-minute aggregation (default: 60)
#   --timeout-s=<n>           Recipe timeout seconds (default: 300)
#   --files-regex=<re>        FILES_TO_PROCESS regex (default: deces-1970\.txt\.gz)
#   --dup-docs=<n>            Chunk size captured for duplicate-_id probe (default: 500)
#   --dup-chunks=<n>          Number of identical chunks to resend (default: 2)
#   --strict-peak-rss         Exit non-zero if cgroup memory.peak is unreadable
#   --keep-volume             Keep the rehearsal docker volume on exit
#   --dry-run                 Print the plan and exit 0 without touching Docker
#
# Rules enforced:
# - DOCKER_CONTEXT=kiri only (no cloud, no S3).
# - No /tmp (all scratch lives under --out inside the worktree).
# - No Python (Bash + jq + curl + Node.js only).
# - Value-free outputs only (no doc bodies, no _id values, raw dataprep/surch logs discarded).
# - Never runs docker prune.
set -Eeuo pipefail
export LC_ALL=C

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
SANITIZER="$SCRIPT_DIR/surch-log-sanitize.mjs"
PROXY_SCRIPT="$SCRIPT_DIR/rehearse-dataprep-proxy.mjs"
SRC_PROJ="$REPO_ROOT/packages/deces-dataprep/projects/deces-dataprep"

SURCH_REF=
OUT=
SAMPLE="$REPO_ROOT/tmp/dataprep-sample"
BACKEND_IMAGE=${M_DATAPREP_BACKEND_IMAGE:-matchid/matchid-backend:0.4.0-300ef7}
PROXY_IMAGE=${REHEARSE_PROXY_IMAGE:-node:24-bookworm-slim}
CHOWN_IMAGE=${CHOWN_IMAGE:-alpine:3}
COUNT_INTERVAL_S=${REHEARSE_COUNT_INTERVAL_S:-60}
CPU_INTERVAL_S=${REHEARSE_CPU_INTERVAL_S:-60}
TIMEOUT_S=${REHEARSE_TIMEOUT_S:-300}
FILES_REGEX=${M_DATAPREP_FILES_TO_PROCESS:-'deces-1970\.txt\.gz'}
DUP_DOCS=${REHEARSE_DUP_DOCS:-500}
DUP_CHUNKS=${REHEARSE_DUP_CHUNKS:-2}
STRICT_PEAK_RSS=0
KEEP_VOLUME=0
DRY=0

# Monthly dataprep env (.github/workflows/dataprep-monthly.yml / run-j.sh defaults).
CHUNK_SIZE=${M_DATAPREP_CHUNK_SIZE:-75000}
ES_THREADS=${M_DATAPREP_ES_THREADS:-30}
RECIPE_THREADS=${M_DATAPREP_RECIPE_THREADS:-32}
RECIPE_QUEUE=${M_DATAPREP_RECIPE_QUEUE:-34}
ES_CHUNK=${M_DATAPREP_ES_CHUNK:-500}
ES_MAX_TRIES=${M_DATAPREP_ES_MAX_TRIES:-3}
ES_PRELOAD=${M_DATAPREP_ES_PRELOAD:-[]}
RECIPE=${M_DATAPREP_RECIPE:-deces_dataprep}
PROJECT_NAME=${M_DATAPREP_PROJECT_NAME:-deces-dataprep}
BACKEND_PORT=${M_DATAPREP_PORT:-8081}
ENG_PORT=${REHEARSE_ENG_PORT:-19200}
PROXY_CTRL_PORT=${REHEARSE_PROXY_CTRL_PORT:-19201}

log() { printf '[rehearse %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --out=*) OUT=${1#*=}; shift ;;
    --out) OUT=${2:?}; shift 2 ;;
    --sample=*) SAMPLE=${1#*=}; shift ;;
    --sample) SAMPLE=${2:?}; shift 2 ;;
    --backend-image=*) BACKEND_IMAGE=${1#*=}; shift ;;
    --backend-image) BACKEND_IMAGE=${2:?}; shift 2 ;;
    --proxy-image=*) PROXY_IMAGE=${1#*=}; shift ;;
    --proxy-image) PROXY_IMAGE=${2:?}; shift 2 ;;
    --chown-image=*) CHOWN_IMAGE=${1#*=}; shift ;;
    --chown-image) CHOWN_IMAGE=${2:?}; shift 2 ;;
    --count-interval-s=*) COUNT_INTERVAL_S=${1#*=}; shift ;;
    --cpu-interval-s=*) CPU_INTERVAL_S=${1#*=}; shift ;;
    --timeout-s=*) TIMEOUT_S=${1#*=}; shift ;;
    --files-regex=*) FILES_REGEX=${1#*=}; shift ;;
    --dup-docs=*) DUP_DOCS=${1#*=}; shift ;;
    --dup-chunks=*) DUP_CHUNKS=${1#*=}; shift ;;
    --strict-peak-rss) STRICT_PEAK_RSS=1; shift ;;
    --keep-volume) KEEP_VOLUME=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *)
      if [ -z "$SURCH_REF" ]; then SURCH_REF=$1; shift
      else die "unexpected extra argument: $1"
      fi
      ;;
  esac
done

[ -n "$SURCH_REF" ] || die "usage: $0 <surch-image-ref> [options]"
for n in COUNT_INTERVAL_S CPU_INTERVAL_S TIMEOUT_S DUP_DOCS DUP_CHUNKS CHUNK_SIZE ES_THREADS RECIPE_THREADS RECIPE_QUEUE ES_CHUNK ES_MAX_TRIES; do
  [[ "${!n}" =~ ^[0-9]+$ ]] || die "$n must be a non-negative integer (got '${!n}')"
done

if [ -z "$OUT" ]; then
  OUT="$REPO_ROOT/tmp/rehearse-dataprep-surch/$(date -u +%Y%m%dT%H%M%SZ)"
fi
case "$OUT" in
  /tmp|/tmp/*) die "refusing --out under /tmp ($OUT); use a worktree-local path" ;;
esac

[ -s "$SANITIZER" ] || die "missing sanitizer: $SANITIZER"
[ -s "$PROXY_SCRIPT" ] || die "missing proxy script: $PROXY_SCRIPT"
[ -d "$SRC_PROJ" ] || die "missing deces-dataprep project dir: $SRC_PROJ"
[ -d "$SAMPLE" ] || die "missing sample dir: $SAMPLE"

if [ "$DRY" = 1 ]; then
  log "DRY dataprep-surch.rehearsal: context=kiri image=$SURCH_REF backend=$BACKEND_IMAGE proxy=$PROXY_IMAGE sample=$SAMPLE out=$OUT"
  log "DRY monthly env: CHUNK_SIZE=$CHUNK_SIZE ES_THREADS=$ES_THREADS RECIPE_THREADS=$RECIPE_THREADS RECIPE_QUEUE=$RECIPE_QUEUE ES_CHUNK=$ES_CHUNK ES_MAX_TRIES=$ES_MAX_TRIES FILES_TO_PROCESS=$FILES_REGEX"
  log "DRY surch env: RUST_LOG=warn,surch_api=info SURCH_ELASTIC_PRODUCT_COMPAT=1 SURCH_POSTINGS_DISK=1 SURCH_SOURCE_COMPRESS=1 SURCH_IDMAP_DISK=1 SURCH_PREFIX_DISK=1 SURCH_FLUSH_BUDGET_BYTES=268435456 SURCH_MERGE_FANIN=8 SURCH_MERGE_MAX_DOCS=7000000 SURCH_DENSIFY_BUDGET_DOCS=1000000 (SURCH_MEMORY_LIMIT_BYTES, SURCH_PHASE_METRICS unset)"
  log "DRY probes: count_interval_s=$COUNT_INTERVAL_S cpu_interval_s=$CPU_INTERVAL_S dup_probe=${DUP_CHUNKS}x${DUP_DOCS}"
  exit 0
fi

export DOCKER_CONTEXT=kiri
for tool in docker jq curl node; do
  command -v "$tool" >/dev/null || die "required tool missing: $tool"
done
docker info >/dev/null 2>&1 || die "DOCKER_CONTEXT=kiri is not reachable"
docker image inspect "$SURCH_REF" >/dev/null 2>&1 || die "surch image not loaded on kiri: $SURCH_REF (pull or docker load it first)"
docker image inspect "$BACKEND_IMAGE" >/dev/null 2>&1 || die "dataprep backend image not loaded on kiri: $BACKEND_IMAGE"
docker image inspect "$PROXY_IMAGE" >/dev/null 2>&1 || die "proxy image not loaded on kiri: $PROXY_IMAGE"
if ! docker image inspect "$CHOWN_IMAGE" >/dev/null 2>&1; then
  log "chown image $CHOWN_IMAGE absent on kiri; using $PROXY_IMAGE for chown 65532:65532"
  CHOWN_IMAGE=$PROXY_IMAGE
fi

mkdir -p "$OUT"
export TMPDIR="$OUT/.tmp"
mkdir -p "$TMPDIR"

RUN_TAG="rehearse-dp-$$"
NET="${RUN_TAG}-net"
ENG_NAME="${RUN_TAG}-surch"
PROXY_NAME="${RUN_TAG}-proxy"
DP_NAME="${RUN_TAG}-dataprep"
VOL_NAME="${RUN_TAG}-data"

STAGED_PROJ="$OUT/.staged-projects"
DP_LOG_DIR="$OUT/.dp-logs"
DP_ENV="$OUT/.dp.env"
STATS_NDJSON="$OUT/.stats.ndjson"
SAMPLER_STOP="$OUT/.stop-sampler"
SAMPLER_PID=

cleanup() {
  if [ -n "$SAMPLER_PID" ]; then
    touch "$SAMPLER_STOP" 2>/dev/null || true
    wait "$SAMPLER_PID" 2>/dev/null || true
  fi
  docker rm -f "$DP_NAME" "$PROXY_NAME" "$ENG_NAME" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  if [ "$KEEP_VOLUME" != 1 ]; then
    docker volume rm -f "$VOL_NAME" >/dev/null 2>&1 || true
  fi
  rm -f -- "$DP_ENV" "$SAMPLER_STOP" "$STATS_NDJSON"
  rm -rf -- "$STAGED_PROJ" "$DP_LOG_DIR" "$TMPDIR"
}
trap cleanup EXIT

parse_mem_bytes() {
  LC_ALL=C awk -v s="${1:-}" '
    BEGIN {
      sub(/[[:space:]]*\/.*/, "", s)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", s)
      if (!match(s, /^([0-9]+(\.[0-9]+)?)[[:space:]]*([A-Za-z]*)$/)) { print "null"; exit }
      val = s; sub(/[^0-9.].*$/, "", val)
      unit = s; sub(/^[0-9.]+[[:space:]]*/, "", unit)
      u = tolower(unit); mult = 1
      if (u == "" || u == "b") mult = 1
      else if (u == "kib") mult = 1024
      else if (u == "mib") mult = 1024 * 1024
      else if (u == "gib") mult = 1024 * 1024 * 1024
      else if (u == "tib") mult = 1024 * 1024 * 1024 * 1024
      else if (u == "kb") mult = 1000
      else if (u == "mb") mult = 1000 * 1000
      else if (u == "gb") mult = 1000 * 1000 * 1000
      else if (u == "tb") mult = 1000 * 1000 * 1000 * 1000
      else { print "null"; exit }
      printf "%.0f\n", (val + 0) * mult
    }'
}

read_cgroup_peak_mem() {
  local cname=$1 pid="" cg_rel="" cg_dir="" peak=null readable=false err=cgroup_missing
  pid=$(docker inspect -f '{{.State.Pid}}' "$cname" 2>/dev/null || echo 0)
  if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ -r "/proc/$pid/cgroup" ]; then
    cg_rel=$(awk -F: '$1 == "0" {print $3; exit}' "/proc/$pid/cgroup" 2>/dev/null || true)
    if [ -n "$cg_rel" ] && [ -d "/sys/fs/cgroup$cg_rel" ]; then
      cg_dir="/sys/fs/cgroup$cg_rel"
      if [ -r "$cg_dir/memory.peak" ]; then
        peak=$(head -1 "$cg_dir/memory.peak" 2>/dev/null || true)
        if [[ "$peak" =~ ^[0-9]+$ ]]; then readable=true; err=null
        else peak=null; err=non_numeric
        fi
      else
        err=unreadable
      fi
    fi
  else
    err=proc_unreadable
  fi
  jq -nc --argjson peak "$peak" --argjson readable "$readable" --arg err "$err" \
    '{memory_peak_bytes:$peak, memory_peak_readable:$readable, memory_peak_error:(if $readable then null else $err end)}'
}

sample_stats_once() {
  local phase=$1 elapsed_s=$2 ts line cname cpup memu pct_num mem_b
  ts=$(date -u +%FT%TZ)
  line=$(docker stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' "$ENG_NAME" "$DP_NAME" 2>/dev/null || true)
  while IFS=$'\t' read -r cname cpup memu; do
    [ -n "$cname" ] || continue
    pct_num=${cpup%%%}
    [[ "$pct_num" =~ ^[0-9]+(\.[0-9]+)?$ ]] || pct_num=null
    mem_b=$(parse_mem_bytes "$memu")
    jq -nc --arg ts "$ts" --arg phase "$phase" --argjson elapsed_s "$elapsed_s" \
      --arg role "$([ "$cname" = "$ENG_NAME" ] && echo engine || echo backend)" \
      --argjson cpu_pct "$pct_num" --argjson mem_bytes "$mem_b" \
      '{ts:$ts, phase:$phase, elapsed_s:$elapsed_s, role:$role, cpu_pct:$cpu_pct, mem_bytes:$mem_bytes}' >> "$STATS_NDJSON"
  done <<< "$line"
}

count_probe() {
  local label=$1 elapsed_s=$2 during=$3 ts resp code body cnt=null err=null
  ts=$(date -u +%FT%TZ)
  resp=$(curl -sS --noproxy '*' -w '\n%{http_code}' "http://127.0.0.1:$ENG_PORT/deces/_count" 2>/dev/null || printf '\nerr\n')
  code=$(printf '%s\n' "$resp" | tail -n 1)
  body=$(printf '%s\n' "$resp" | sed '$d')
  if [ -n "$body" ]; then
    cnt=$(jq -c '.count // null' <<< "$body" 2>/dev/null || echo null)
    err=$(jq -c '.error.type // null' <<< "$body" 2>/dev/null || echo null)
    [[ "$cnt" =~ ^[0-9]+$ ]] || cnt=null
  fi
  [[ "$code" =~ ^[0-9]{3}$ ]] || code=0
  jq -nc --arg lib "$label" --arg ts "$ts" --argjson elapsed_s "$elapsed_s" \
    --argjson http_code "$code" --argjson count "$cnt" --argjson error_type "$err" \
    --argjson during_ingest "$during" \
    '{label:$lib, ts:$ts, elapsed_s:$elapsed_s, http_code:$http_code, count:$count, error_type:$error_type, during_ingest:$during_ingest}'
}

log "starting kiri rehearsal for $SURCH_REF -> $OUT"
docker network create "$NET" >/dev/null
docker volume create "$VOL_NAME" >/dev/null
docker run --rm --pull=never --user 0:0 -v "$VOL_NAME:/data" "$CHOWN_IMAGE" chown 65532:65532 /data >/dev/null

# Stage real deces-dataprep project with upload_chunk.yml override so CHUNK_SIZE is honored.
mkdir -p "$STAGED_PROJ/$PROJECT_NAME" "$DP_LOG_DIR"
cp -a "$SRC_PROJ/." "$STAGED_PROJ/$PROJECT_NAME/"
chmod 777 "$DP_LOG_DIR" 2>/dev/null || true
cat > "$STAGED_PROJ/$PROJECT_NAME/upload_chunk.yml" <<'YAML'
connectors:
  upload:
    type: filesystem
    directory: upload/
    chunk: !ENV ${CHUNK_SIZE}
YAML

SURCH_OCI_REV=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$SURCH_REF" 2>/dev/null || true)
[ "$SURCH_OCI_REV" = "<no value>" ] && SURCH_OCI_REV=
SURCH_IMAGE_ID=$(docker image inspect -f '{{.Id}}' "$SURCH_REF" 2>/dev/null || echo unknown)
log "surch image id=$SURCH_IMAGE_ID oci_revision=${SURCH_OCI_REV:-<none>}"

# Start surch with exact Run M builder env (RUST_LOG=warn,surch_api=info; no SURCH_MEMORY_LIMIT_BYTES / SURCH_PHASE_METRICS).
docker run -d --name "$ENG_NAME" --network "$NET" \
  --log-driver=json-file --log-opt max-size=50m --log-opt max-file=2 \
  -v "$VOL_NAME:/data" \
  -e SURCH_HOST=0.0.0.0 \
  -e SURCH_PORT=9200 \
  -e SURCH_DATA_DIR=/data \
  -e SURCH_ELASTIC_PRODUCT_COMPAT=1 \
  -e SURCH_POSTINGS_DISK=1 \
  -e SURCH_SOURCE_COMPRESS=1 \
  -e SURCH_IDMAP_DISK=1 \
  -e SURCH_PREFIX_DISK=1 \
  -e SURCH_FLUSH_BUDGET_BYTES=268435456 \
  -e SURCH_MERGE_FANIN=8 \
  -e SURCH_MERGE_MAX_DOCS=7000000 \
  -e SURCH_DENSIFY_BUDGET_DOCS=1000000 \
  -e SURCH_SEARCH_QUEUE_CAPACITY=1000 \
  -e SURCH_SEARCH_QUEUE_BYTES=104857600 \
  -e RUST_LOG=warn,surch_api=info \
  -p "127.0.0.1:$ENG_PORT:9200" \
  "$SURCH_REF" >/dev/null

READY=0
for _ in $(seq 1 120); do
  docker inspect -f '{{.State.Running}}' "$ENG_NAME" 2>/dev/null | grep -qx true || {
    docker logs --tail=50 "$ENG_NAME" >&2 || true
    die "surch exited during startup"
  }
  if curl -fsS --noproxy '*' "http://127.0.0.1:$ENG_PORT/" >/dev/null 2>&1; then READY=1; break; fi
  sleep 1
done
[ "$READY" = 1 ] || { docker logs --tail=50 "$ENG_NAME" >&2 || true; die "surch did not become ready in 120s"; }
log "surch ready"

# Start value-free reverse proxy + duplicate-_id probe controller.
docker run -d --name "$PROXY_NAME" --network "$NET" \
  --log-driver=json-file --log-opt max-size=20m --log-opt max-file=2 \
  -e LISTEN_PORT=9200 \
  -e CTRL_PORT=9201 \
  -e TARGET_HOST="$ENG_NAME" \
  -e TARGET_PORT=9200 \
  -e DUP_TARGET_DOCS="$DUP_DOCS" \
  -e DUP_CAPTURE_COUNT="$DUP_CHUNKS" \
  -v "$PROXY_SCRIPT:/app/proxy.mjs:ro" \
  -p "127.0.0.1:$PROXY_CTRL_PORT:9201" \
  "$PROXY_IMAGE" node /app/proxy.mjs >/dev/null

P_READY=0
for _ in $(seq 1 30); do
  if curl -fsS --noproxy '*' "http://127.0.0.1:$PROXY_CTRL_PORT/health" >/dev/null 2>&1; then P_READY=1; break; fi
  sleep 0.5
done
[ "$P_READY" = 1 ] || die "rehearsal proxy did not become ready"
log "proxy ready (ctrl port $PROXY_CTRL_PORT)"

# Start real matchid-backend with monthly dataprep env.
umask 077
cat > "$DP_ENV" <<ENV
BACKEND_PORT=$BACKEND_PORT
NO_AUTH=True
ES_HOST=$PROXY_NAME
ES_THREADS=$ES_THREADS
ES_CHUNK=$ES_CHUNK
ES_MAX_TRIES=$ES_MAX_TRIES
ES_PRELOAD=$ES_PRELOAD
CHUNK_SIZE=$CHUNK_SIZE
RECIPE_THREADS=$RECIPE_THREADS
RECIPE_QUEUE=$RECIPE_QUEUE
DATAGOUV_CONNECTOR=upload
FILES_TO_PROCESS=$FILES_REGEX
DATAPREP_PROJECT_NAME=$PROJECT_NAME
STORAGE_BUCKET=unused
STORAGE_ACCESS_KEY=unused
STORAGE_SECRET_KEY=unused
ENV

docker run -d --name "$DP_NAME" --network "$NET" \
  --log-driver=json-file --log-opt max-size=20m --log-opt max-file=2 \
  --env-file "$DP_ENV" \
  -v "$STAGED_PROJ:/matchID/projects:ro" \
  -v "$DP_LOG_DIR:/matchID/log" \
  -v "$SAMPLE:/matchID/upload:ro" \
  "$BACKEND_IMAGE" >/dev/null

DP_READY=0
for _ in $(seq 1 60); do
  if docker exec "$DP_NAME" curl -fsS --noproxy '*' -o /dev/null "http://localhost:$BACKEND_PORT/matchID/api/v0/connectors/" 2>/dev/null; then
    DP_READY=1; break
  fi
  sleep 1
done
[ "$DP_READY" = 1 ] || { docker logs --tail=50 "$DP_NAME" >&2 || true; die "dataprep backend did not become ready in 60s"; }

# Verify connector readback (value-free keys only).
docker exec "$DP_NAME" curl -fsS --noproxy '*' "http://localhost:$BACKEND_PORT/matchID/api/v0/connectors/" \
  | jq -c '{upload_chunk: .upload.chunk, es: {host: .elasticsearch.host, port: .elasticsearch.port, chunk: .elasticsearch.chunk, thread_count: .elasticsearch.thread_count, max_tries: .elasticsearch.max_tries, safe: .elasticsearch.safe}}' > "$OUT/connector-readback.json" || true
log "dataprep ready: $(cat "$OUT/connector-readback.json" 2>/dev/null || echo '?')"

: > "$STATS_NDJSON"
rm -f -- "$SAMPLER_STOP"
T0_MS=$(date +%s%3N)
(
  while [ ! -f "$SAMPLER_STOP" ]; do
    NOW_MS=$(date +%s%3N)
    EL=$(awk -v a="$T0_MS" -v b="$NOW_MS" 'BEGIN{printf "%.3f", (b-a)/1000}')
    sample_stats_once "run" "$EL"
    sleep 2
  done
) &
SAMPLER_PID=$!

TRIG_CODE=$(docker exec "$DP_NAME" curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' \
  -XPUT "http://localhost:$BACKEND_PORT/matchID/api/v0/recipes/$RECIPE/run" || echo err)
log "triggered recipe $RECIPE HTTP=$TRIG_CODE"
[[ "$TRIG_CODE" =~ ^2[0-9][0-9]$ ]] || die "recipe trigger failed (HTTP $TRIG_CODE)"

WAITED=0
LOG_FILE=
COMPLETED=false
while [ "$WAITED" -lt "$TIMEOUT_S" ]; do
  LOG_FILE=$(find "$DP_LOG_DIR" -maxdepth 2 -type f -iname "*${RECIPE}*" 2>/dev/null | sort | tail -n 1 || true)
  if [ -n "$LOG_FILE" ] && grep -q 'end of all' "$LOG_FILE" 2>/dev/null; then
    COMPLETED=true
    break
  fi
  if ! docker inspect -f '{{.State.Running}}' "$DP_NAME" 2>/dev/null | grep -qx true; then
    log "ERROR: dataprep exited before 'end of all'"
    break
  fi
  sleep 2
  WAITED=$(( WAITED + 2 ))
done
T1_MS=$(date +%s%3N)
WALL_S=$(awk -v a="$T0_MS" -v b="$T1_MS" 'BEGIN{printf "%.3f", (b-a)/1000}')
touch "$SAMPLER_STOP"
wait "$SAMPLER_PID" 2>/dev/null || true
SAMPLER_PID=
sample_stats_once "post_run" "$WALL_S"

# Value-free parse of dataprep log (raw log deleted in cleanup).
DP_CHUNKS=0 DP_LINES=0 DP_RETRIED=0 DP_FAILED=0 DP_OOOPS=0 DP_429=0 DP_ITEM_ERR=0 DP_TIMEOUTS=0 DP_SUCCEEDED=false DP_LOG_WALL=null
if [ -n "$LOG_FILE" ] && [ -s "$LOG_FILE" ]; then
  DP_CHUNKS=$(grep -c 'inserted subchunk ' "$LOG_FILE" 2>/dev/null || true)
  DP_LINES=$(awk '/inserted subchunk / { for (i = 1; i <= NF; i++) if ($(i+1) == "lines") s += $i } END { print s + 0 }' "$LOG_FILE" 2>/dev/null || echo 0)
  DP_RETRIED=$(grep -cE 'inserted subchunk .* on [0-9]+(st|nd|rd|th) try' "$LOG_FILE" 2>/dev/null || true)
  DP_FAILED=$(grep -cE 'elasticsearch bulk of subchunk .* failed after [0-9]+ tr(y|ies)' "$LOG_FILE" 2>/dev/null || true)
  DP_OOOPS=$(grep -c 'Ooops' "$LOG_FILE" 2>/dev/null || true)
  DP_429=$(grep -ciE 'HTTP[[:space:]]+429|status[^0-9]*429|es_rejected_execution_exception|Too Many Requests' "$LOG_FILE" 2>/dev/null || true)
  DP_ITEM_ERR=$(grep -cE 'BulkIndexError|elasticsearch bulk of subchunk .* failed' "$LOG_FILE" 2>/dev/null || true)
  DP_TIMEOUTS=$(grep -c 'ConnectionTimeout' "$LOG_FILE" 2>/dev/null || true)
  grep -qE 'end : run.*successfully' "$LOG_FILE" 2>/dev/null && DP_SUCCEEDED=true
  DP_LOG_WALL=$(LC_ALL=C awk '
    function to_epoch(d, t, dp, tp, y, m, dy, era, yoe, doy, doe, days) {
      split(d, dp, "-"); split(t, tp, ":")
      y = dp[1]+0; m = dp[2]+0; dy = dp[3]+0
      if (m <= 2) { y -= 1; m += 9 } else { m -= 3 }
      era = int(y/400); yoe = y - era*400
      doy = int((153*m + 2)/5) + dy - 1
      doe = yoe*365 + int(yoe/4) - int(yoe/100) + doy
      days = era*146097 + doe - 719468
      return days*86400 + tp[1]*3600 + tp[2]*60 + tp[3]
    }
    /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9](\.[0-9]+)?/ {
      ts = to_epoch($1, $2)
      if (!seen) { t0 = ts; seen = 1 }
      t1 = ts
    }
    END { if (seen && t1 >= t0) printf "%.3f\n", t1 - t0; else print "null" }
  ' "$LOG_FILE" 2>/dev/null || echo null)
fi
[[ "$DP_LOG_WALL" =~ ^[0-9]+(\.[0-9]+)?$ ]] || DP_LOG_WALL=null
jq -nc \
  --argjson wall_s "$WALL_S" --argjson recipe_log_wall_s "$DP_LOG_WALL" \
  --argjson inserted_chunks "${DP_CHUNKS:-0}" --argjson inserted_lines "${DP_LINES:-0}" \
  --argjson retried_chunks "${DP_RETRIED:-0}" --argjson failed_subchunks "${DP_FAILED:-0}" \
  --argjson ooops_count "${DP_OOOPS:-0}" --argjson http_429_count "${DP_429:-0}" \
  --argjson item_errors "${DP_ITEM_ERR:-0}" --argjson connection_timeouts "${DP_TIMEOUTS:-0}" \
  --argjson completed "$COMPLETED" --argjson succeeded "$DP_SUCCEEDED" \
  '{schema:"bench.dataprep.v1", wall_s:$wall_s, recipe_log_wall_s:$recipe_log_wall_s,
    inserted_chunks:$inserted_chunks, inserted_lines:$inserted_lines,
    retried_chunks:$retried_chunks, failed_subchunks:$failed_subchunks,
    ooops_count:$ooops_count, http_429_count:$http_429_count,
    item_errors:$item_errors, connection_timeouts:$connection_timeouts,
    completed:$completed, succeeded:$succeeded}' > "$OUT/dataprep-summary.json"
log "dataprep done in ${WALL_S}s: $(cat "$OUT/dataprep-summary.json")"

# Two _count checks COUNT_INTERVAL_S apart (sampling stats in between).
C1_JSON=$(count_probe "t0" "$WALL_S" false)
log "_count #1: $C1_JSON"
WAIT_REM=$COUNT_INTERVAL_S
EL_WAIT=0
while [ "$WAIT_REM" -gt 0 ]; do
  STEP=5
  [ "$WAIT_REM" -lt "$STEP" ] && STEP=$WAIT_REM
  sleep "$STEP"
  WAIT_REM=$(( WAIT_REM - STEP ))
  EL_WAIT=$(( EL_WAIT + STEP ))
  NOW_MS=$(date +%s%3N)
  EL=$(awk -v a="$T0_MS" -v b="$NOW_MS" 'BEGIN{printf "%.3f", (b-a)/1000}')
  sample_stats_once "wait" "$EL"
done
NOW_MS=$(date +%s%3N)
C2_EL=$(awk -v a="$T0_MS" -v b="$NOW_MS" 'BEGIN{printf "%.3f", (b-a)/1000}')
C2_JSON=$(count_probe "t${COUNT_INTERVAL_S}" "$C2_EL" false)
log "_count #2: $C2_JSON"

# Duplicate-_id probe: resend 2 identical 500-doc chunks captured in memory by proxy.
DUP_JSON=$(curl -fsS --noproxy '*' -XPOST "http://127.0.0.1:$PROXY_CTRL_PORT/dup-probe" 2>/dev/null || echo '{"ok":false,"error":"probe_call_failed"}')
printf '%s\n' "$DUP_JSON" > "$OUT/dup-probe.json"
log "dup-probe: $(jq -c '{ok, chunks_probed, ratios: [.chunks[]? | {chunk_index, dur_ratio: .dur_ratio_resend_over_orig, took_ratio: .took_ratio_resend_over_orig}]}' "$OUT/dup-probe.json" 2>/dev/null || echo '?')"

# Verify _count did not double after duplicate-_id resend.
sleep 3
NOW_MS=$(date +%s%3N)
C3_EL=$(awk -v a="$T0_MS" -v b="$NOW_MS" 'BEGIN{printf "%.3f", (b-a)/1000}')
C3_JSON=$(count_probe "post_dup_probe" "$C3_EL" false)
log "_count post-dup-probe: $C3_JSON"

jq -nc --argjson target_s "$COUNT_INTERVAL_S" --argjson s1 "$C1_JSON" --argjson s2 "$C2_JSON" --argjson s3 "$C3_JSON" '
  {
    schema: "campaign-v1/rehearse-counts",
    interval_target_s: $target_s,
    sample_1: $s1,
    sample_2: $s2,
    post_dup_probe: $s3,
    delta_s: (($s2.elapsed_s - $s1.elapsed_s) * 1000 | round / 1000),
    delta_docs: (if ($s1.count != null and $s2.count != null) then ($s2.count - $s1.count) else null end),
    dup_probe_count_preserved: (if ($s2.count != null and $s3.count != null) then ($s2.count == $s3.count) else null end)
  }' > "$OUT/counts.json"

# Capture proxy value-free stats.
curl -fsS --noproxy '*' "http://127.0.0.1:$PROXY_CTRL_PORT/stats" > "$OUT/proxy-stats.json" 2>/dev/null || echo '{}' > "$OUT/proxy-stats.json"

# Capture engine AND backend peak RSS (loudly report if cgroup memory.peak is unreadable).
ENG_CG=$(read_cgroup_peak_mem "$ENG_NAME")
BE_CG=$(read_cgroup_peak_mem "$DP_NAME")
ENG_DOCKER_PEAK=$(jq -s '[.[] | select(.role=="engine" and .mem_bytes != null) | .mem_bytes] | max // null' "$STATS_NDJSON")
BE_DOCKER_PEAK=$(jq -s '[.[] | select(.role=="backend" and .mem_bytes != null) | .mem_bytes] | max // null' "$STATS_NDJSON")
ENG_PEAK_OK=$(jq -r '.memory_peak_readable' <<< "$ENG_CG")
BE_PEAK_OK=$(jq -r '.memory_peak_readable' <<< "$BE_CG")
PEAK_OK=true
PEAK_FAILS='[]'
if [ "$ENG_PEAK_OK" != true ]; then
  PEAK_OK=false
  log "ERROR: engine memory.peak unreadable ($(jq -r '.memory_peak_error' <<< "$ENG_CG"), docker_stats_peak_bytes=$ENG_DOCKER_PEAK)"
  PEAK_FAILS=$(jq -c '. + ["engine:'"$(jq -r '.memory_peak_error' <<< "$ENG_CG")"'"]' <<< "$PEAK_FAILS")
fi
if [ "$BE_PEAK_OK" != true ]; then
  PEAK_OK=false
  log "ERROR: dataprep-backend memory.peak unreadable ($(jq -r '.memory_peak_error' <<< "$BE_CG"), docker_stats_peak_bytes=$BE_DOCKER_PEAK)"
  PEAK_FAILS=$(jq -c '. + ["backend:'"$(jq -r '.memory_peak_error' <<< "$BE_CG")"'"]' <<< "$PEAK_FAILS")
fi
jq -nc --argjson eng "$ENG_CG" --argjson be "$BE_CG" \
  --argjson eng_dp "$ENG_DOCKER_PEAK" --argjson be_dp "$BE_DOCKER_PEAK" \
  --argjson ok "$PEAK_OK" --argjson fails "$PEAK_FAILS" \
  '{schema:"campaign-v1/rehearse-peak-rss", peak_rss_ok:$ok, peak_rss_failures:$fails,
    engine:($eng + {docker_stats_mem_peak_bytes:$eng_dp}),
    backend:($be + {docker_stats_mem_peak_bytes:$be_dp})}' > "$OUT/peak-rss.json"

# Aggregate CPU per minute (bucketed by CPU_INTERVAL_S) for both engine and backend.
jq -s --argjson bucket "$CPU_INTERVAL_S" '
  group_by((.elapsed_s / $bucket | floor) + 1) |
  map({
    minute: ((.[0].elapsed_s / $bucket | floor) + 1),
    engine_cpu_pct_avg: (([.[] | select(.role=="engine" and .cpu_pct != null) | .cpu_pct]) as $a | if ($a|length)>0 then (($a|add)/($a|length)*100|round/100) else null end),
    engine_cpu_pct_max: ([.[] | select(.role=="engine" and .cpu_pct != null) | .cpu_pct] | max // null),
    engine_mem_peak_bytes: ([.[] | select(.role=="engine" and .mem_bytes != null) | .mem_bytes] | max // null),
    backend_cpu_pct_avg: (([.[] | select(.role=="backend" and .cpu_pct != null) | .cpu_pct]) as $a | if ($a|length)>0 then (($a|add)/($a|length)*100|round/100) else null end),
    backend_cpu_pct_max: ([.[] | select(.role=="backend" and .cpu_pct != null) | .cpu_pct] | max // null),
    backend_mem_peak_bytes: ([.[] | select(.role=="backend" and .mem_bytes != null) | .mem_bytes] | max // null),
    samples: length
  })' "$STATS_NDJSON" > "$OUT/cpu-per-min.json"

# Value-free surch logs (RUST_LOG=warn,surch_api=info; top 50 patterns + last 200 lines).
docker logs "$ENG_NAME" 2>&1 | node "$SANITIZER" --engine=surch-rehearse --rust-log="warn,surch_api=info" --top=50 --tail=200 --out="$OUT/surch-logs.json"

# Data directory file count + du -sb (value-free via RO mount).
docker run --rm --pull=never -v "$VOL_NAME:/data:ro" "$PROXY_IMAGE" node -e '
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");
const seen = new Set();
let fileCount = 0, logicalBytes = 0, dedupBytes = 0;
const exts = {};
function walk(d) {
  for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (ent.isFile()) {
      const st = fs.statSync(p);
      fileCount++;
      logicalBytes += st.size;
      const k = st.dev + ":" + st.ino;
      if (!seen.has(k)) { seen.add(k); dedupBytes += st.size; }
      const ext = path.extname(ent.name) || "(none)";
      exts[ext] = (exts[ext] || 0) + 1;
    }
  }
}
walk("/data");
let duSb = null;
try {
  duSb = Number.parseInt(execSync("du -sb /data", { encoding: "utf8" }).trim().split(/\s+/)[0], 10);
} catch {}
console.log(JSON.stringify({ schema: "campaign-v1/rehearse-data-dir", du_sb_bytes: duSb, file_count: fileCount, unique_inodes: seen.size, logical_bytes: logicalBytes, dedup_bytes: dedupBytes, exts }, null, 2));
' > "$OUT/data-dir.json"

# Combined value-free summary.
jq -n \
  --arg at "$(date -u +%FT%TZ)" \
  --arg surch_ref "$SURCH_REF" \
  --arg surch_id "$SURCH_IMAGE_ID" \
  --arg surch_rev "${SURCH_OCI_REV:-}" \
  --arg backend "$BACKEND_IMAGE" \
  --argjson chunk_size "$CHUNK_SIZE" --argjson es_threads "$ES_THREADS" \
  --argjson recipe_threads "$RECIPE_THREADS" --argjson recipe_queue "$RECIPE_QUEUE" \
  --argjson es_chunk "$ES_CHUNK" \
  --slurpfile dp "$OUT/dataprep-summary.json" \
  --slurpfile counts "$OUT/counts.json" \
  --slurpfile data_dir "$OUT/data-dir.json" \
  --slurpfile peak "$OUT/peak-rss.json" \
  --slurpfile cpu "$OUT/cpu-per-min.json" \
  --slurpfile logs "$OUT/surch-logs.json" \
  --slurpfile dup "$OUT/dup-probe.json" \
  --slurpfile proxy "$OUT/proxy-stats.json" \
  '{
    schema: "campaign-v1/dataprep-surch-rehearsal",
    generated_at: $at,
    value_free: true,
    surch_image: { ref: $surch_ref, id: $surch_id, oci_revision: (if $surch_rev == "" then null else $surch_rev end) },
    backend_image: $backend,
    monthly_env: { CHUNK_SIZE: $chunk_size, ES_THREADS: $es_threads, RECIPE_THREADS: $recipe_threads, RECIPE_QUEUE: $recipe_queue, ES_CHUNK: $es_chunk, RUST_LOG: "warn,surch_api=info" },
    dataprep: $dp[0],
    counts: $counts[0],
    data_dir: $data_dir[0],
    peak_rss: $peak[0],
    cpu_per_min: $cpu[0],
    surch_logs: { total_lines: $logs[0].total_lines, unique_patterns: $logs[0].unique_patterns, top_lines_count: ($logs[0].top_lines | length), last_200_count: ($logs[0].last_200_lines | length) },
    dup_probe: $dup[0],
    bulk: $proxy[0].bulk
  }' > "$OUT/summary.json"

log "rehearsal complete -> $OUT/summary.json"
jq -c '{completed:.dataprep.completed, docs:.counts.sample_2.count, dup_preserved:.counts.dup_probe_count_preserved, du_sb:.data_dir.du_sb_bytes, files:.data_dir.file_count, peak_rss_ok:.peak_rss.peak_rss_ok, dup_ok:.dup_probe.ok, log_lines:.surch_logs.total_lines}' "$OUT/summary.json"

if [ "$STRICT_PEAK_RSS" = 1 ] && [ "$PEAK_OK" != true ]; then
  die "--strict-peak-rss: cgroup memory.peak unreadable"
fi
if [ "$COMPLETED" != true ]; then
  die "dataprep recipe did not reach 'end of all'"
fi
