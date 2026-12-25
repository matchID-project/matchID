#!/usr/bin/env bash
# Paired Docker run on kiri or via the dedicated VM entry point. No published ports, cloud credentials or shared data.
set -Eeuo pipefail
umask 077
B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/pair-config.sh"
pair_select_image
[[ $# -le 1 && ${1:---u100} =~ ^--(u100|fast|terms)$ ]] || pair_error 'unknown paired mode'
unset BENCH_PROFILE
[[ ${VM_SLOT:-} =~ ^paired-(sample|monthly)$ && ${OUT:-} == "${ROOT:-}/run/paired" ]] ||
  pair_error 'use the paired bootstrap entry point'
slot_locked "$lock" || { log "missing bootstrap lock"; exit 1; }
profile=${VM_SLOT#paired-}
pair_check_probe "$profile" "${1:---u100}"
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
guard() {
  slot_locked "$lock" || pair_error 'lost bootstrap lock'
  "$storage_probe" "${1:-run}" || pair_error "storage or load guard refused ${1:-run}"
}
remove_volumes() {
  local volumes vol
  volumes=$(docker volume ls -q --filter "label=$label") || return 1
  for vol in $volumes; do
    docker volume rm "$vol" >/dev/null || return 1
  done
  volumes=$(docker volume ls -q --filter "label=$label") || return 1
  [[ -z $volumes ]]
}
cleanup() {
  local id ids networks
  ids=$(docker ps -aq --filter "label=$label") || return 1
  for id in $ids; do
    docker rm -fv "$id" >/dev/null || return 1
  done
  remove_volumes || return 1
  if [[ $net ]]; then docker network rm "$net" >/dev/null || return 1; net=; fi
  ids=$(docker ps -aq --filter "label=$label") || return 1
  networks=$(docker network ls -q --filter "label=$label") || return 1
  [[ -z $ids && -z $networks ]]
}
trap 'cleanup || exit 1' EXIT
trap 'exit 1' INT TERM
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
if [[ $profile == monthly ]]; then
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
[[ -z $(find "$SAMPLE" -mindepth 1 ! -type f -print -quit) ]] || pair_error 'non-regular input file'
(cd "$SAMPLE" && sha256sum --strict -c --status "$manifest") || pair_error 'input manifest checksum failed'
guard
slot_claim || { log "already claimed"; exit 1; }
mkdir -m 700 "$OUT"
since=$(date -u +%FT%TZ)
mkdir "$OUT/evidence" "$OUT/run"
printf 'Disposable Docker rehearsal\n' > "$OUT/evidence/runner.log"
INPUT_ROOT=$(sha256sum "$manifest" | cut -d' ' -f1)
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
  guard
  docker run -d --pull=never --network "$net" --network-alias "$role" --name "$tag-$role" \
    --label "$label" --log-driver none --cpus "$cpu" --memory "$mem" --memory-swap "$mem" "$@" >/dev/null
  caps=$(docker inspect -f '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}' "$tag-$role")
  awk -v c="$cpu" -v m="$mem" 'BEGIN{bytes=m*(m~/g$/?1073741824:1048576)} {exit !($1==c*1e9 && $2==bytes && $3==bytes)}' <<<"$caps" ||
    pair_error "unexpected CPU, memory or swap cap for $role"
  printf '%s %s %s\n' "$side" "$role" "$caps" >> "$OUT/evidence/limits.txt"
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
ram driver "$api" 0.75 1g --network-alias elasticsearch --network-alias smtp-sink \
  -v "$B/..:/bench:ro" -e BACKEND_TOKEN_KEY -e PAIR_FIRST -e INPUT_ROOT -e PAIR_CSV_PROBE -e "REHEARSAL_PROFILE=$profile"
wait_for driver 90 test -e /ram/ready
docker exec "$tag-driver" node -e 'process.exit(Number(parseInt(process.versions.node,10)<18))' ||
  pair_error 'driver and producer image requires Node 18+'
measure() { node "$B/paired-meter.mjs" "$OUT/evidence" "$tag" "$side" "$@"; }
engine_storage() {
  local uid=$1 data=$2 vol
  guard
  for vol in "$tag-data" "$tag-snap"; do
    docker volume create --label "$label" "$vol" >/dev/null
    [[ $(docker volume inspect -f '{{index .Labels "matchid.rehearsal"}}' "$vol") == "$tag" ]]
  done
  docker run --rm --cpus 0.1 --memory 64m --memory-swap 64m --label "$label" --log-driver none --pull=never --network none --user 0:0 \
    --read-only --cap-drop ALL --cap-add CHOWN -v "$tag-data:/data" -v "$tag-snap:/snap" \
    "$node_img" chown "$uid" /data /snap
  mounts=(-v "$tag-data:$data" -v "$tag-snap:/snap")
}
projection=off
if [[ $profile == sample && ${1:---u100} != --terms ]]; then projection=pending; fi
for side in "${order[@]}"; do
  echo "starting $side" >&2
  if [[ $side == es ]]; then
    engine_storage 1000 /usr/share/elasticsearch/data
    start engine "$engine_cpu" "$engine_mem" "${mounts[@]}" -e path.repo=/snap \
      --tmpfs /usr/share/elasticsearch/logs:uid=1000,size=32m --tmpfs /scratch:uid=1000,size=128m,exec \
      -e ES_TMPDIR=/scratch -e discovery.type=single-node -e xpack.security.enabled=false \
      -e xpack.ml.enabled=false -e ingest.geoip.downloader.enabled=false \
      -e cluster.routing.allocation.disk.threshold_enabled=false \
      -e "ES_JAVA_OPTS=-Xms$heap -Xmx$heap -XX:ActiveProcessorCount=$workers" "$es"
  else
    engine_storage 65532 /data
    start engine "$engine_cpu" "$engine_mem" "${mounts[@]}" -e SURCH_PORT=9200 -e SURCH_HOST=0.0.0.0 \
      -e SURCH_DATA_DIR=/data -e SURCH_ELASTIC_PRODUCT_COMPAT=1 -e SURCH_POSTINGS_DISK=1 \
      -e SURCH_SEARCH_THREADS="$workers" -e SURCH_BULK_THREADS="$workers" -e RAYON_NUM_THREADS="$workers" \
      -e SURCH_SEARCH_QUEUE_CAPACITY=1000 -e SURCH_SEARCH_QUEUE_BYTES=104857600 \
      -e SURCH_SOURCE_COMPRESS=1 -e SURCH_IDMAP_DISK=1 -e SURCH_PREFIX_DISK=1 \
      -e SURCH_FLUSH_BUDGET_BYTES=268435456 -e SURCH_MERGE_FANIN=8 \
      -e SURCH_MERGE_MAX_DOCS=7000000 -e SURCH_DENSIFY_BUDGET_DOCS=1000000 "$surch"
    pair_record_container > "$OUT/evidence/surch-identity.json"
  fi
  wait_for driver 240 node -e 'fetch("http://engine:9200/",{signal:AbortSignal.timeout(1000)}).then(x=>process.exit(+!x.ok),()=>process.exit(1))'
  ram dataprep "$dp" "$dp_cpu" "$dp_mem" -v "$B/../../deces-dataprep/projects/deces-dataprep:/project:ro" \
    -v "$B/..:/bench:ro" \
    -v "$SAMPLE:/ram/root/run/bench-input:ro" -e BACKEND_PORT=8081 -e NO_AUTH=True -e ES_HOST=engine \
    -e ES_THREADS=30 -e ES_CHUNK=500 -e ES_MAX_TRIES=3 -e ES_PRELOAD=[] \
    -e CHUNK_SIZE=75000 -e RECIPE_THREADS=32 -e RECIPE_QUEUE=34 -e DATAGOUV_CONNECTOR=upload \
    -e "FILES_TO_PROCESS=$filter" -e DATAPREP_PROJECT_NAME=deces-dataprep \
    -e STORAGE_ACCESS_KEY=unused -e STORAGE_SECRET_KEY=unused -e STORAGE_BUCKET=unused \
    -e OPENBLAS_NUM_THREADS=1 -e OMP_NUM_THREADS=1
  wait_for dataprep 90 test -d /ram/root/matchID/log
  guard
  # The producer clocks the PUT through the terminal marker inside its
  # existing outer Node runtime. Keep validation outside that clock.
  measure ingest "$deadline"
  inserted=$(docker exec "$tag-dataprep" sh -ec '
    cd /ram/root/matchID/log
    i=0
    until grep -q "end : run.*successfully" *deces_dataprep*; do
      i=$((i+1)); [ "$i" -le 50 ] || exit 1; sleep 0.1
    done
    ! grep -Eq "Ooops|ConnectionTimeout|BulkIndexError|failed after|HTTP[[:space:]]+429|es_rejected_execution_exception|Too Many Requests|elasticsearch bulk of subchunk .* failed|inserted subchunk .* on [0-9]+(st|nd|rd|th) try" *deces_dataprep* || exit 1
    grep -c "inserted subchunk " *deces_dataprep*
  ')
  [[ $inserted =~ ^[0-9]+$ ]]
  if [[ $profile == sample ]]; then (( inserted == 55 )); else (( inserted >= 58715 )); fi
  guard
  measure indexed "$inserted"
  remove_role dataprep
  ram redis "$cache" 0.25 640m
  wait_for redis 45 chroot /ram/root redis-cli ping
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
remove_role driver
unset BACKEND_TOKEN_KEY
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
