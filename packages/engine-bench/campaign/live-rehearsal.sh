#!/usr/bin/env bash
# Paired Docker run on kiri or via the dedicated VM entry point. No published ports, cloud credentials or shared data.
set -Eeuo pipefail
umask 077
B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/pair-config.sh"
pair_select_image
[[ $# -le 1 && ${1:---u100} =~ ^--(u100|fast|terms)$ ]] || pair_error 'unknown paired mode'
unset BENCH_PROFILE
[[ ${VM_SLOT:-} =~ ^paired-(sample|monthly|scale)$ && ${OUT:-} == "${ROOT:-}/run/paired" ]] ||
  pair_error 'use the paired bootstrap entry point'
slot_locked "$lock" || { log "missing bootstrap lock"; exit 1; }
profile=${VM_SLOT#paired-}
if [[ $profile == scale ]]; then
  [[ $EUID != 0 && ${DOCKER_CONTEXT:-} == kiri && -z ${DOCKER_HOST:-} &&
     $ROOT != /srv/bench && ${PAIR_SCALE_GUARD_PID:-} == "$PPID" &&
     -v PAIR_SURCH_IMAGE_ID && ${1:---u100} == --u100 &&
     ${PAIR_SCALE_STEP:-} =~ ^(small|medium|full)$ && ${PAIR_SCALE_INDEX_ONLY:-} =~ ^[01]$ &&
     ${PAIR_SCALE_REPEATS:-} =~ ^([1-9]|[1-9][0-9])$ &&
     ( $PAIR_SCALE_INDEX_ONLY == 1 || $PAIR_SCALE_REPEATS == 1 ) ]] ||
    pair_error 'invalid workstation scale settings'
  export PAIR_CSV_PROBE=1 PAIR_WIDE_PROBE=1
  if [[ $PAIR_SCALE_INDEX_ONLY == 1 ]]; then
    PAIR_CSV_PROBE=0 PAIR_WIDE_PROBE=0
  fi
  PAIR_FIRST=es
else
  pair_check_probe "$profile" "${1:---u100}"
fi
storage=volume
PAIR_FIRST=${PAIR_FIRST:-es}
case "$PAIR_FIRST" in
  es) order=(es surch) ;;
  surch) order=(surch es) ;;
  *) pair_error 'PAIR_FIRST must be es or surch' ;;
esac
export PAIR_FIRST
for cmd in docker node jq sha256sum zstd openssl tar timeout flock cmp hostname; do
  command -v "$cmd" >/dev/null || pair_error "required command missing: $cmd"
done
node -e 'process.exit(+ (parseInt(process.versions.node, 10) < 18))' ||
  { log "need Node 18+ for the host sampler"; exit 1; }
[[ -r /sys/fs/cgroup/cgroup.controllers ]] || { log "need cgroup v2"; exit 1; }
read -r ncpu mem < <(docker info --format '{{.NCPU}} {{.MemTotal}}') || pair_error 'Docker capacity unavailable'
# Kiri's local daemon can omit MemTotal. The scale launcher has already
# verified that the daemon, its data directory and the supervisor are local.
if [[ $profile == scale && $mem == 0 ]]; then
  mem=$(awk '/^MemTotal:/ {printf "%.0f\n", $2 * 1024; found=1} END {exit !found}' /proc/meminfo) ||
    pair_error 'host memory capacity unavailable'
fi
# The sample peaks at 9 GiB in containers. Allow for reserved pages on
# 16 decimal GB machines and insist on 2 GiB of available headroom.
(( ncpu >= 4 && mem >= 12 * 1024**3 )) || { log "need 4 CPUs and 12 GiB visible"; exit 1; }
awk '/^MemAvailable:/ {ok=$2>=11*1024*1024} END {exit !ok}' /proc/meminfo ||
  { log "need 11 GiB available"; exit 1; }
node_img=node@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
es=docker.elastic.co/elasticsearch/elasticsearch@sha256:159534b0af912835c708face6c4620029adbbd0d27c8cccd34968d2dba8d74b8
tag=bench-$(cat /proc/sys/kernel/random/uuid)
label="matchid.rehearsal=$tag"
net=
interrupted=0
guard() {
  slot_locked "$lock" || { pair_error 'lost bootstrap lock'; return 1; }
  "$storage_probe" "${1:-run}" || pair_error "storage or load guard refused ${1:-run}"
}
cleanup_docker() {
  if [[ $profile == scale ]]; then timeout --foreground -k 2s 8s docker "$@"; else docker "$@"; fi
}
remove_volumes() {
  local volumes vol
  volumes=$(cleanup_docker volume ls -q --filter "label=$label") || return 1
  for vol in $volumes; do
    cleanup_docker volume rm "$vol" >/dev/null || return 1
  done
  volumes=$(cleanup_docker volume ls -q --filter "label=$label") || return 1
  [[ -z $volumes ]]
}
cleanup() {
  local id ids networks
  ids=$(cleanup_docker ps -aq --filter "label=$label") || return 1
  for id in $ids; do
    cleanup_docker rm -fv "$id" >/dev/null || return 1
  done
  remove_volumes || return 1
  if [[ $net ]]; then
    docker network rm "$net" >/dev/null || return 1
    net=
  fi
  ids=$(cleanup_docker ps -aq --filter "label=$label") || return 1
  networks=$(cleanup_docker network ls -q --filter "label=$label") || return 1
  [[ -z $ids && -z $networks ]]
}
finish() {
  local status=$?
  trap - EXIT
  if [[ $profile == scale ]]; then
    # Keep cleanup alive when a stop arrives during the EXIT trap.
    trap '' INT TERM
    local settle= cleanup_status=0
    if (( interrupted )); then settle=interrupted; fi
    node "$B/scale-guard.mjs" cleanup "$OUT/evidence" "$settle" || cleanup_status=$?
    [[ ! -d $OUT/input ]] || rm -rf -- "$OUT/input"
    (( cleanup_status == 0 )) || exit 1
  else
    trap - INT TERM
    cleanup || exit 1
  fi
  exit "$status"
}
trap finish EXIT
trap 'interrupted=1; exit 1' INT TERM
if [[ -v PAIR_SURCH_IMAGE_ID ]]; then
  pair_check_image
  for ref in "$node_img" "$es"; do
    docker image inspect "$ref" --format '{{.Id}}' >/dev/null ||
      pair_error "local mode requires the existing image $ref"
  done
else
  for ref in "$node_img" "$es" "$surch"; do
    guard
    if ! docker image inspect "$ref" --format '{{.Id}}' >/dev/null 2>&1; then
      if [[ $ref == "$es" ]]; then guard pull; else guard small-pull; fi
    fi
    timeout 300 docker pull --platform linux/amd64 --quiet "$ref" >/dev/null
  done
  pair_check_image
fi
dp=matchid_matchid-backend_0.4.0-300ef7.tar
api=matchid_deces-backend_engine-bench-ref10k.tar
cache=redis_7.2-alpine.tar
archive() {
  guard
  echo "$2  $BUNDLE_SRC/inputs/images/$1" | sha256sum -c --status || pair_error "archive checksum failed for $1"
}
archive "$dp" c93540572c9339c59cf2cf1a237836627e128cd8a6c18b6c2d501671fb0ef294
archive "$api" 5868f9f271966f4270fa476e6f3ebba2e143b5b34f93f0fe024f62bd160ac051
archive "$cache" c5a6c7a3c593cbdd0f6a9614cbf5b21d8728d5a8bfcbef85878ebce3d243468a
(cd "$BENCH_REFS_DIR" && sha256sum --strict -c --status "$B/rehearsal-refs.sha256") ||
  pair_error 'frozen reference data checksum failed'
filter='deces-1970\.txt\.gz'
workers=2 engine_cpu=1.5 engine_mem=4g heap=1g dp_cpu=1.5 dp_mem=4g deadline=180
if [[ $profile == scale ]]; then
  . "$B/scale-input.sh"
  input_lines=$(scale_input_lines "$PAIR_SCALE_STEP")
  dp_mem=$(node "$B/scale-guard.mjs" dataprep-limit)
  # Interpolate the 600 s and 1200 s ingest budgets by input lines, rounding up.
  line_span=$((969803 - 100000))
  deadline=$((600 + (600 * (input_lines - 100000) + line_span - 1) / line_span))
  filter='deces-1975\.txt\.gz'
  if [[ $PAIR_SCALE_STEP == full ]]; then
    filter='deces-(1975|2000)\.txt\.gz'
  fi
elif [[ $profile == monthly ]]; then
  # Only reachable via --rehearse-monthly on the spending owner's VM.
  [[ $(awk '/MemTotal/ {print $2}' /proc/meminfo) -ge 126000000 && $(nproc) -ge 14 ]] ||
    pair_error 'monthly requires 14 CPUs and 126000000 KiB of RAM'
  workers=14 engine_cpu=14 engine_mem=74g heap=62000m dp_cpu=14 dp_mem=42g deadline=2700
  filter='deces-((19[7-9][0-9]|20(0[0-9]|1[0-9]|2[0-4]))|202[56]-m(0[1-9]|1[0-2]))\.txt\.gz'
  manifest=$B/monthly-input.sha256
  [[ $(wc -l < "$manifest") == 224 && $(find "$SAMPLE" -mindepth 1 -maxdepth 1 | wc -l) == 224 ]] ||
    pair_error 'monthly manifest and input must each contain 224 entries'
  [[ $(find "$SAMPLE" -type f -printf '%s\n' | awk '{n+=$1} END{printf "%.0f",n}') == 1222304503 ]] ||
    pair_error 'monthly input byte count differs from the frozen set'
else
  manifest=$B/rehearsal-input.sha256
  [[ $(find "$SAMPLE" -mindepth 1 | wc -l) == 2 ]] || pair_error 'sample requires exactly two input files'
fi
if [[ $profile != scale ]]; then
  [[ -z $(find "$SAMPLE" -mindepth 1 ! -type f -print -quit) ]] || pair_error 'non-regular input file'
  (cd "$SAMPLE" && sha256sum --strict -c --status "$manifest") || pair_error 'input manifest checksum failed'
fi
guard
slot_claim || { log "already claimed"; exit 1; }
mkdir -m 700 "$OUT"
since=$(date -u +%FT%TZ)
mkdir "$OUT/evidence" "$OUT/run"
printf 'Disposable Docker rehearsal\n' > "$OUT/evidence/runner.log"
if [[ $profile == scale ]]; then
  printf '%s\n' "$tag" > "$OUT/evidence/run-label.txt"
  node "$B/scale-guard.mjs" progress pair input
  scale_input "$PAIR_SCALE_STEP" "$PAIR_SCALE_SOURCE" "$SAMPLE/fichier-opposition-deces-261209.csv.gz" "$OUT/input"
  rm -- "$SAMPLE/fichier-opposition-deces-261209.csv.gz"
  SAMPLE=$OUT/input
  timeout 60 node "$B/scale-input-count.mjs" raw "$SAMPLE" > "$OUT/evidence/scale-input-raw.json"
  jq -e --argjson rows "$input_lines" '.inputRows == $rows' "$OUT/evidence/scale-input-raw.json" >/dev/null ||
    pair_error 'scale input row count differs from the selected size'
  INPUT_ROOT=$(cd "$SAMPLE" && sha256sum -- *.gz | sha256sum | cut -d' ' -f1)
else
  INPUT_ROOT=$(sha256sum "$manifest" | cut -d' ' -f1)
fi
export INPUT_ROOT
jq -n --arg first "$PAIR_FIRST" --arg profile "$profile" --arg storage "$storage" --arg root "$INPUT_ROOT" \
  --arg es "$es" --arg surch "$surch" --arg revision "$PAIR_SURCH_REVISION" --arg node "$node_img" \
  --argjson probe "$PAIR_CSV_PROBE" --argjson wide "$PAIR_WIDE_PROBE" \
  '{first:$first,profile:$profile,storage:$storage,inputs:$root,es:$es,surch:$surch,surchRevision:$revision,node:$node,csvProbe:($probe==1)}
    + if $wide==1 then {wideProbe:true} else {} end' > "$OUT/evidence/run.json"
net=$(docker network create --internal --label "$label" "$tag")
start() {
  local role=$1 cpu=$2 mem=$3 caps
  shift 3
  guard || return 1
  docker run -d --pull=never --network "$net" --network-alias "$role" --name "$tag-$role" \
    --label "$label" --log-driver none --cpus "$cpu" --memory "$mem" --memory-swap "$mem" "$@" >/dev/null || return 1
  caps=$(docker inspect -f '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}' "$tag-$role") || return 1
  awk -v c="$cpu" -v m="$mem" 'BEGIN{bytes=m*(m~/g$/?1073741824:1048576)} {exit !($1==c*1e9 && $2==bytes && $3==bytes)}' <<<"$caps" ||
    { pair_error "unexpected CPU, memory or swap cap for $role"; return 1; }
  printf '%s %s %s\n' "$side" "$role" "$caps" >> "${evidence:-$OUT/evidence}/limits.txt"
}
ram() {
  local role=$1 image=$2 cpu=$3 mem=$4
  shift 4
  start "$role" "$cpu" "$mem" --read-only --tmpfs /ram:exec,size="$mem" \
    -v "$B/rehearsal-ram.sh:/run/archive.sh:ro" -v "$BUNDLE_SRC/inputs/images/$image:/image.tar:ro" \
    "$@" "$node_img" sh /run/archive.sh "$role"
}
wait_for() {
  local role=$1 n=$2 i
  shift 2
  for (( i=0; i<n; i++ )); do
    if [[ $(docker inspect -f '{{.State.Running}}' "$tag-$role") != true ]]; then break; fi
    if docker exec "$tag-$role" "$@" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "unready: $role" >&2
  return 1
}
remove_role() {
  local id
  id=$(docker inspect -f '{{.Id}}' "$tag-$1")
  [[ $(docker inspect -f '{{index .Config.Labels "matchid.rehearsal"}}' "$id") == "$tag" ]]
  [[ ${2:-} == optional || $(docker inspect -f '{{.State.Running}} {{.State.OOMKilled}}' "$id") == 'true false' ]]
  docker rm -fv "$id" >/dev/null
}
BACKEND_TOKEN_KEY=$(openssl rand -hex 32)
export BACKEND_TOKEN_KEY
side=both
driver_mem=1g
driver_refs=()
if [[ $profile == scale ]]; then
  driver_mem=2g
  if [[ $PAIR_CSV_PROBE == 1 ]]; then
    driver_refs=(-v "$BENCH_REFS_DIR/communes.json:/refs/communes.json:ro" -e COMMUNES_JSON=/refs/communes.json)
  fi
fi
ram driver "$api" 0.75 "$driver_mem" --network-alias elasticsearch --network-alias smtp-sink \
  -v "$B/..:/bench:ro" -e BACKEND_TOKEN_KEY -e PAIR_FIRST -e INPUT_ROOT -e PAIR_CSV_PROBE -e "REHEARSAL_PROFILE=$profile" \
  "${driver_refs[@]}"
wait_for driver 90 test -e /ram/ready
docker exec "$tag-driver" node -e 'process.exit(Number(parseInt(process.versions.node,10)<18))' ||
  pair_error 'driver and producer image requires Node 18+'
if [[ $profile == scale ]]; then
  docker exec "$tag-driver" node -e 'process.exit(Number(typeof AbortSignal.any !== "function"))' ||
    pair_error 'scale driver requires AbortSignal.any'
fi
measure() { node "$B/paired-meter.mjs" "${evidence:-$OUT/evidence}" "$tag" "$side" "$@"; }
engine_storage() {
  local uid=$1 data=$2 reuse=$3 vol
  guard || return 1
  data_vol=$tag-data snap_vol=$tag-snap
  if [[ $profile == scale ]]; then data_vol+=-$side; snap_vol+=-$side; fi
  for vol in "$data_vol" "$snap_vol"; do
    if (( ! reuse )); then docker volume create --label "$label" "$vol" >/dev/null || return 1; fi
    [[ $(docker volume inspect -f '{{index .Labels "matchid.rehearsal"}}' "$vol") == "$tag" ]] || return 1
  done
  if (( ! reuse )); then
    docker run --rm --cpus 0.1 --memory 64m --memory-swap 64m --label "$label" --log-driver none --pull=never --network none --user 0:0 \
      --read-only --cap-drop ALL --cap-add CHOWN -v "$data_vol:/data" -v "$snap_vol:/snap" \
      "$node_img" chown "$uid" /data /snap || return 1
  fi
  mounts=(-v "$data_vol:$data" -v "$snap_vol:/snap")
}
projection=off
if [[ $profile == sample && ${1:---u100} != --terms ]]; then projection=pending; fi
scale_status() {
  printf '%s\n' "$2" > "$evidence/$1.status"
  local diagnosis="$evidence/$side-$1-failure.json"
  local memory="$evidence/$side-$1-memory.json"
  if [[ $2 == 'failed HTTP 429 '* && -s $diagnosis ]]; then
    jq --arg reason "$2" 'if .memoryFault then . else .reason = $reason | .code = $reason end' "$diagnosis" > "$diagnosis.next"
    mv "$diagnosis.next" "$diagnosis"
  elif [[ $2 == failed* && ! -s $diagnosis ]]; then
    [[ -s $memory ]] || memory=/dev/null
    jq -n --arg phase "$1" --argjson line "${BASH_LINENO[0]}" --arg code "$2" --slurpfile memory "$memory" \
      '{phase:$phase,file:"live-rehearsal.sh",line:$line,code:$code,reason:$code}
       + if $memory[0] then {roleMemory:$memory[0]} else {} end' > "$diagnosis"
  fi
}
scale_skip() {
  local reason=$1 phase
  shift
  for phase; do
    node "$B/scale-guard.mjs" progress "$side" "pass $pass" "$phase" 'not measured'
    scale_status "$phase" "$reason"
  done
}
scale_phase() {
  local phase=$1
  shift
  node "$B/scale-guard.mjs" progress "$side" "pass $pass" "$phase"
  if measure "$@" 2>"$evidence/$phase.log"; then
    if [[ $phase != indexing ]]; then scale_status "$phase" measured; fi
  else
    scale_status "$phase" failed
    return 1
  fi
}
scale_size() {
  docker run --rm --cpus 0.1 --memory 64m --memory-swap 64m --label "$label" \
    --log-driver none --pull=never --network none --user 0:0 --read-only \
    -v "$data_vol:/data:ro" "$node_img" du -sk /data |
    awk 'NR==1 && $1~/^[1-9][0-9]*$/ {printf "%.0f\n", $1*1024; ok=1} END {exit !ok}'
}
start_backend() {
  ram redis "$cache" 0.25 640m || return 1
  wait_for redis 45 chroot /ram/root redis-cli ping || return 1
  ram backend "$api" 1.25 2g \
    -v "$BENCH_REFS_DIR/communes.json:/refs/communes.json:ro" \
    -v "$BENCH_REFS_DIR/disposable-mail.txt:/refs/disposable-mail.txt:ro" \
    -v "$BENCH_REFS_DIR/userDB.json:/refs/userDB.json:ro" \
    -v "$BENCH_REFS_DIR/wikidata.json:/refs/wikidata.json:ro" \
    -e NODE_ENV=production -e APP=deces-backend -e APP_VERSION=ref10k -e BACKEND_PORT=8080 \
    -e APP_DNS=deces.local -e APP_URL=http://deces.local -e ES_URL=http://elasticsearch:9200 -e ES_INDEX=deces \
    -e BACKEND_PROXY_PATH=/deces/api/v1 -e BACKEND_LOG_LEVEL=error -e BACKEND_LOG_TIMER=60 \
    -e BACKEND_JOB_CONCURRENCY=6 -e BACKEND_CHUNK_CONCURRENCY=3 -e BACKEND_TMPFILE_PERSISTENCE=3600000 \
    -e BACKEND_TMP_MAX=1000000 -e BACKEND_TMP_DURATION=14400 -e BACKEND_TMP_WINDOW=86400 \
    -e API_SSL=0 -e SMTP_HOST=smtp-sink -e SMTP_PORT=1025 -e SMTP_TLS_SELFSIGNED=1 -e API_EMAIL=bench@example.invalid \
    -e COMMUNES_JSON=/refs/communes.json -e DISPOSABLE_MAIL=/refs/disposable-mail.txt \
    -e DB_JSON=/refs/userDB.json -e WIKIDATA_LINKS=/refs/wikidata.json -e JOBS=/data/jobs -e PROOFS=/data/proofs \
    -e REDIS_PORT=6379 -e REDIS_HOST=redis -e BACKEND_TOKEN_KEY
}
start_engine() {
  local reuse=$1 identity=surch-identity
  if (( reuse )); then identity=surch-serving-identity; fi
  if [[ $profile != scale ]]; then echo "starting $side" >&2; fi
  if [[ $side == es ]]; then
    engine_storage 1000 /usr/share/elasticsearch/data "$reuse" || return 1
    start engine "$engine_cpu" "$engine_mem" "${mounts[@]}" -e path.repo=/snap \
      --tmpfs /usr/share/elasticsearch/logs:uid=1000,size=32m --tmpfs /scratch:uid=1000,size=128m,exec \
      -e ES_TMPDIR=/scratch -e discovery.type=single-node -e xpack.security.enabled=false \
      -e xpack.ml.enabled=false -e ingest.geoip.downloader.enabled=false \
      -e cluster.routing.allocation.disk.threshold_enabled=false \
      -e "ES_JAVA_OPTS=-Xms$heap -Xmx$heap -XX:ActiveProcessorCount=$workers" "$es" || return 1
  else
    engine_storage 65532 /data "$reuse" || return 1
    start engine "$engine_cpu" "$engine_mem" "${mounts[@]}" -e SURCH_PORT=9200 -e SURCH_HOST=0.0.0.0 \
      -e SURCH_DATA_DIR=/data -e SURCH_ELASTIC_PRODUCT_COMPAT=1 -e SURCH_POSTINGS_DISK=1 \
      -e SURCH_SEARCH_THREADS="$workers" -e SURCH_BULK_THREADS="$workers" -e RAYON_NUM_THREADS="$workers" \
      -e SURCH_SEARCH_QUEUE_CAPACITY=1000 -e SURCH_SEARCH_QUEUE_BYTES=104857600 \
      -e SURCH_SOURCE_COMPRESS=1 -e SURCH_IDMAP_DISK=1 -e SURCH_PREFIX_DISK=1 \
      -e SURCH_FLUSH_BUDGET_BYTES=268435456 -e SURCH_MERGE_FANIN=8 \
      -e SURCH_MERGE_MAX_DOCS=7000000 -e SURCH_DENSIFY_BUDGET_DOCS=1000000 "$surch" || return 1
    pair_record_container > "${evidence:-$OUT/evidence}/$identity.json" || return 1
  fi
  wait_for driver 240 node -e 'fetch("http://engine:9200/",{signal:AbortSignal.timeout(1000)}).then(x=>process.exit(+!x.ok),()=>process.exit(1))'
}
scale_close_engine() {
  local vol volumes
  if docker inspect "$tag-engine" >/dev/null 2>&1; then remove_role engine optional; fi
  if [[ ${1:-} == retain ]]; then return; fi
  volumes=$(cleanup_docker volume ls -q --filter "label=$label") || exit 1
  for vol in $volumes; do
    case "$vol" in
      "$tag-data-$side"|"$tag-snap-$side") cleanup_docker volume rm "$vol" >/dev/null || exit 1 ;;
    esac
  done
}
scale_serve() {
  # The canonical pool comes from ES. Snapshot and direct probes can still
  # run if pool selection fails.
  scale_phase pool pool "$docs" || :
  restored=0
  if scale_phase snapshot snapshot "$docs"; then
    if scale_phase restore restore "$docs"; then restored=1; fi
  else
    scale_skip 'successful snapshot required' restore
  fi
  if (( restored )); then
    if start_backend; then
      for leg in U B M; do scale_phase "$leg" serve "$docs" - "$leg" || :; done
      scale_phase terms terms "$docs" || :
    else
      measure startup-memory backend
      scale_skip 'backend or Redis startup failed' U B M terms
    fi
    for role in backend redis; do
      if docker inspect "$tag-$role" >/dev/null 2>&1; then remove_role "$role" optional; fi
    done
    scale_phase F16 project "$docs" || :
  else
    scale_skip 'restored index required' U B M terms F16
  fi
  if probe_baseline=$(measure probe-start 2>"$evidence/probe-start.log"); then
    if (( restored )); then measure csv "$docs" "$probe_baseline" || :; fi
    measure wide "$docs" "$probe_baseline" || :
    measure probe-end "$probe_baseline" 2>"$evidence/probe-end.log" ||
      scale_status probe-end failed
  else
    scale_status probe-start failed
  fi
}
start_dataprep() {
  local -a scale_env=()
  # Dataprep logs naive local timestamps. The scale scanner reads them as UTC.
  if [[ $profile == scale ]]; then scale_env=(-e TZ=UTC -e REHEARSAL_PROFILE=scale); fi
  ram dataprep "$dp" "$dp_cpu" "$dp_mem" -v "$B/../../deces-dataprep/projects/deces-dataprep:/project:ro" \
    -v "$B/..:/bench:ro" \
    -v "$SAMPLE:/ram/root/run/bench-input:ro" -e BACKEND_PORT=8081 -e NO_AUTH=True -e ES_HOST=engine \
    -e ES_THREADS=30 -e ES_CHUNK=500 -e ES_MAX_TRIES=3 -e ES_PRELOAD=[] \
    -e CHUNK_SIZE=75000 -e RECIPE_THREADS=32 -e RECIPE_QUEUE=34 -e DATAGOUV_CONNECTOR=upload \
    -e "FILES_TO_PROCESS=$filter" -e DATAPREP_PROJECT_NAME=deces-dataprep \
    -e STORAGE_ACCESS_KEY=unused -e STORAGE_SECRET_KEY=unused -e STORAGE_BUCKET=unused \
    -e OPENBLAS_NUM_THREADS=1 -e OMP_NUM_THREADS=1 "${scale_env[@]}" || return 1
  if [[ $profile == scale ]]; then
    wait_for dataprep 90 test -f /ram/dataprep-ready || return 1
    docker exec "$tag-dataprep" cat /ram/dataprep-patch.json > "$evidence/$side-dataprep-patch.json"
  else
    wait_for dataprep 90 test -d /ram/root/matchID/log
  fi
}
dataprep_check() { docker exec "$tag-dataprep" sh -ec '
  cd /ram/root/matchID/log
  i=0
  until grep -q "end : run.*successfully" *deces_dataprep*; do
    i=$((i+1)); [ "$i" -le "$1" ] || exit 1; sleep 0.1
  done
  ! grep -Eq "Ooops|ConnectionTimeout|BulkIndexError|failed after|HTTP[[:space:]]+429|es_rejected_execution_exception|Too Many Requests|elasticsearch bulk of subchunk .* failed|inserted subchunk .* on [0-9]+(st|nd|rd|th) try" *deces_dataprep* || exit 1
  grep -c "inserted subchunk " *deces_dataprep*
' dataprep-check "${1:-50}"; }
scale_index_counters() {
  timeout 6 docker exec "$tag-driver" node /bench/campaign/scale-index-validation.mjs counters "$side" \
    > "$evidence/$side-index-counters-$1.json" 2>/dev/null || :
}
scale_dataprep_evidence() {
  local wait_ms=$1 start
  start=$(jq -r '.startedAtMs // 0' "$evidence/$side-clock.json" 2>/dev/null) || start=0
  timeout 25 docker exec "$tag-dataprep" node /bench/campaign/scale-index-validation.mjs \
    scan /ram/root/matchID/log "$start" "$wait_ms" "$input_lines" > "$evidence/$side-dataprep.json" 2>/dev/null
}
scale_expected_input() {
  local raw
  raw=$(cat "$OUT/evidence/scale-input-raw.json") || return 1
  timeout 220 docker exec "$tag-dataprep" node /bench/campaign/scale-input-count.mjs \
    expected "$raw" > "$OUT/evidence/scale-input.json" || return 1
  # Transfer the private UID set directly between the two tmpfs mounts.
  timeout 15 docker exec "$tag-dataprep" cat /ram/expected-uids |
    timeout 15 docker exec -i "$tag-driver" sh -ec 'umask 077; cat > /ram/expected-uids' || return 1
  docker exec "$tag-dataprep" rm /ram/expected-uids
}
schedule=("${order[@]}")
if [[ $profile == scale ]]; then
  for ((i=1; i<PAIR_SCALE_REPEATS; i++)); do
    if ((i % 2)); then schedule+=("${order[1]}" "${order[0]}"); else schedule+=("${order[@]}"); fi
  done
fi
leg_index=0
pair_docs=
for side in "${schedule[@]}"; do
  if [[ $profile == scale ]]; then
    pass=$((leg_index / 2 + 1))
    ((leg_index+=1))
    evidence="$OUT/evidence/pass-$pass-$side"
    mkdir "$evidence"
    cp "$OUT/evidence/run.json" "$evidence/"
    node "$B/scale-guard.mjs" progress "$side" "pass $pass" startup
    if ! start_engine 0; then
      measure startup-memory engine
      scale_status indexing failed
      scale_close_engine
      continue
    fi
    if ! start_dataprep; then
      measure startup-memory dataprep
      scale_status indexing failed
      if docker inspect "$tag-dataprep" >/dev/null 2>&1; then remove_role dataprep optional; fi
      scale_close_engine
      continue
    fi
    if [[ ! -s $OUT/evidence/scale-input.json ]]; then
      node "$B/scale-guard.mjs" progress pair 'expected identifiers'
      if ! scale_expected_input; then
        measure startup-memory expected
        scale_status indexing failed
        exit 1
      fi
    fi
  else
    start_engine 0
    start_dataprep
  fi
  guard
  # The producer clocks the PUT through the terminal marker inside its
  # existing outer Node runtime. Keep validation outside that clock.
  if [[ $profile == scale ]]; then
    scale_index_counters before
    wait_ms=15000
    if ! scale_phase indexing ingest "$deadline"; then
      wait_ms=0
    fi
    validation_error='failed dataprep log evidence unavailable'
    if scale_dataprep_evidence "$wait_ms"; then
      validation_error=$(jq -r '.failure // empty' "$evidence/$side-dataprep.json")
    fi
    scale_index_counters after
    remove_role dataprep optional
    if [[ $validation_error && ( $wait_ms != 0 || $validation_error == 'failed HTTP 429 '* ) ]]; then
      scale_status indexing "$validation_error"
    fi
    if [[ $wait_ms == 0 ]]; then
      scale_close_engine
      continue
    fi
    if [[ -z $validation_error ]]; then scale_status indexing measured; fi
  else
    measure ingest "$deadline"
  fi
  if [[ $profile == scale ]]; then
    if ! scale_phase count count; then
      scale_close_engine
      continue
    fi
    docs=$(jq -er '.docs' "$evidence/$side-count.json")
    guard
    if docker stop --time 30 "$tag-engine" >/dev/null && bytes=$(scale_size); then
      printf '%s\n' "$bytes" > "$evidence/index-bytes.txt"
    fi
    if (( docs > input_lines )); then
      scale_status count "failed indexed-record count $docs exceeds the input line count $input_lines"
    fi
    if [[ $PAIR_SCALE_INDEX_ONLY == 0 && $(cat "$evidence/count.status") == measured ]]; then
      scale_close_engine retain
    else
      scale_close_engine
    fi
    continue
  fi
  inserted=$(dataprep_check)
  [[ $inserted =~ ^[0-9]+$ ]]
  if [[ $profile == sample ]]; then (( inserted == 55 )); else (( inserted >= 58715 )); fi
  guard
  measure indexed "$inserted"
  remove_role dataprep
  start_backend
  guard
  measure serve "${1:---u100}"
  remove_role backend
  remove_role redis
  # Post-measurement, on the restored index. Keep the two engines' resource
  # evidence even if the additional diagnostic fails. Check it after collection.
  if [[ $projection == pending ]]; then
    guard
    if receipt=$(docker exec "$tag-driver" node /bench/campaign/live-rehearsal.mjs project "$side"); then
      if [[ $side != "$PAIR_FIRST" ]]; then
        if jq -se 'length==1 and .[0].records==27005 and all(..|scalars; type=="number")' <<<"$receipt" >/dev/null; then
          printf '%s\n' "$receipt" > "$OUT/evidence/f16.json"
          projection=done
        else
          projection=failed
        fi
      fi
    else
      projection=failed
    fi
  fi
  engine_removal=
  if [[ $PAIR_CSV_PROBE == 1 || $PAIR_WIDE_PROBE == 1 ]]; then
    probe_baseline=$(measure probe-start)
    engine_removal=optional
  fi
  if [[ $PAIR_CSV_PROBE == 1 ]]; then
    guard
    measure csv "${1:---u100}" "$probe_baseline"
  fi
  if [[ $PAIR_WIDE_PROBE == 1 ]]; then
    guard
    measure wide "${1:---u100}" "$probe_baseline"
  fi
  if [[ $engine_removal == optional ]]; then measure probe-end "$probe_baseline"; fi
  remove_role engine "$engine_removal"
  remove_volumes
done
if [[ $profile == scale ]]; then
  docker exec "$tag-driver" rm -f /ram/expected-uids
  for ((pass=1; pass<=PAIR_SCALE_REPEATS; pass++)); do
    pair_file="$OUT/evidence/pass-$pass-pair.json"
    reason='identifier validation receipt unavailable'
    if node "$B/scale-index-validation.mjs" pair "$OUT/evidence" "$pass" > "$pair_file"; then
      reason=$(jq -r '.failure // empty' "$pair_file")
    fi
    if [[ $reason ]]; then
      node "$B/scale-guard.mjs" progress pair "pass $pass" 'indexed identifiers failed'
      for side in "${order[@]}"; do
        evidence="$OUT/evidence/pass-$pass-$side"
        if [[ $(cat "$evidence/count.status" 2>/dev/null || :) == measured ]]; then
          scale_status count "failed $reason"
        fi
      done
    else
      pair_docs=$(jq -er '.expectedRecords' "$pair_file")
      node "$B/scale-guard.mjs" progress pair "pass $pass" 'indexed identifiers agreed'
    fi
  done
fi
if [[ $profile == scale && $PAIR_SCALE_INDEX_ONLY == 0 ]]; then
  pass=1
  for side in "${order[@]}"; do
    evidence="$OUT/evidence/pass-1-$side"
    if [[ $(cat "$OUT/evidence/pass-1-es/count.status" 2>/dev/null || :) != measured ||
          $(cat "$OUT/evidence/pass-1-surch/count.status" 2>/dev/null || :) != measured ]]; then
      scale_skip 'validated index coverage and identifier agreement required' reopen
      scale_close_engine
      continue
    fi
    node "$B/scale-guard.mjs" progress "$side" "pass $pass" restart
    if start_engine 1; then
      if scale_phase reopen reopen "$pair_docs"; then
        docs=$pair_docs
        scale_serve
      fi
    else
      measure startup-memory reopen
      scale_status reopen failed
    fi
    scale_close_engine
  done
fi
remove_role driver
unset BACKEND_TOKEN_KEY
if [[ $profile == scale ]]; then exit 0; fi
node "$B/paired-meter.mjs" "$OUT/evidence" report "${1:---u100}"
if [[ $projection == done ]]; then
  node "$B/f16-projection.mjs" "$OUT/evidence" report || projection=failed
fi
slot=rehearsal
mkdir -p "$OUT/results/$slot"
S3_ENV_FILE=/dev/null BENCH_OUT="$OUT/evidence" BENCH_RUN="$OUT/run" RUN_ID="$tag" bash "$B/pack.sh" --role j --slot "$slot" --no-push
cp "$OUT/evidence/pack/"{DONE.json,"$tag".tar.zst,"$tag".tar.zst.sha256} "$OUT/results/$slot/"
bash "$B/collect.sh" j --slot "$slot" --source "local:$OUT" --once --since "$since" \
  --expect-host "$(hostname -s)" --out "$OUT/collected"
jq -e '.marker=="DONE" and .evidence_complete==true' "$OUT/collected/$slot/DONE.json" >/dev/null
for file in "$OUT"/evidence/{*.json,limits.txt,resources.md}; do cmp "$file" "$OUT/collected/$slot/$tag/$(basename "$file")"; done
node "$B/paired-meter.mjs" "$OUT/collected/$slot/$tag" verify "${1:---u100}" >/dev/null
cleanup
trap - EXIT
echo 'teardown verified'
if [[ $projection != off ]]; then
  [[ $projection == done ]] || { log 'F16 incomplete, resource evidence collected'; exit 1; }
  jq -c . "$OUT/collected/$slot/$tag/f16.json"
  node "$B/f16-projection.mjs" "$OUT/collected/$slot/$tag" verify
fi
if jq -e '(.engineFaults // []) | length > 0' \
    "$OUT/collected/$slot/$tag/resources.json" >/dev/null; then
  log 'engine fault during optional probe, resource evidence collected'
  exit 11
fi
if jq -e '[.csvProbe, .wideProbe] | any(.status == "incomplete")' \
    "$OUT/collected/$slot/$tag/resources.json" >/dev/null; then
  log 'optional probe incomplete, resource evidence collected'
  exit 10
fi
