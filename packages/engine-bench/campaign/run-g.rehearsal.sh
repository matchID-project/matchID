#!/usr/bin/env bash
# run-g.rehearsal.sh — répétition L2 à 10k : vrai user-data du bundle G,
# bucket local en couches, vraies images et cgroups, snapshot de graine en
# lecture seule, emballage et collect.sh, puis refus d'un préfixe déjà peuplé.
#
# BUNDLE_NEW=<bundle-g avec des corps synthétiques> BUNDLE_BASE=<bundle de base> \
#   BENCH_CACHE=<cache du worktree> ./run-g.rehearsal.sh [--skip-stale]
# CORPUS_SRC désigne le corpus du manifeste. Seule la tranche 10k est ingérée.
# Les commandes système et drop_caches sont simulés comme dans run-e.rehearsal.sh.
set -Eeuo pipefail
export LC_ALL=C
umask 077
B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
case "${1:-}" in
  -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  ''|--skip-stale) ;;
  *) printf 'option inconnue (voir --help)\n' >&2; exit 2 ;;
esac
BENCH_CACHE=${BENCH_CACHE:-$(node "$B/../chemins.mjs" --cache)}
BUNDLE_NEW=${BUNDLE_NEW:?bundle G avec des corps synthétiques requis}
BUNDLE_BASE=${BUNDLE_BASE:?bundle de base requis}
CORPUS_SRC=${CORPUS_SRC:-$HOME/surch-bench-data/deces-28M.ndjson.zst}
S3_HOST=${S3_HOST:-172.17.0.1}
W=$BENCH_CACHE/campaign-v1/rehearsal-g-$(date -u +%Y%m%dT%H%M%SZ)-$$
VM=$W/vm
LOG=$W/log
NET=bench-net-${W##*/}
export REHEARSAL_DOCKER
REHEARSAL_DOCKER=$(command -v docker)
export REHEARSAL_ANCHOR="campaign-v1-g-rehearsal=${W##*/}"
SLICE=surch/tests/matchid_compat/deces/slice-10000-backend.ndjson.gz
die() { printf '[run-g.rehearsal] FAIL: %s (journaux %s)\n' "$*" "$LOG" >&2; exit 1; }
for f in manifest.json user-data-g.sh upload-delta.txt toolchain.tar.zst inputs/private/realq/g-bodies.ndjson; do
  [ -s "$BUNDLE_NEW/$f" ] || die "bundle G incomplet : $f"
done
[ -s "$CORPUS_SRC" ] && [ -s "$BUNDLE_BASE/manifest.json" ] || die "bundle de base ou corpus absent"
# Les noms des moteurs et volumes sont ceux du runner partagé.
NAMES='bench-es bench-surch bench-surch-restored'
VOLUMES='bench-es-data bench-surch-data bench-surch-restored-data'
for name in $NAMES; do
  if docker inspect "$name" >/dev/null 2>&1; then die "conteneur déjà présent : $name"; fi
done
for volume in $VOLUMES; do
  if docker volume inspect "$volume" >/dev/null 2>&1; then die "volume déjà présent : $volume"; fi
done
mkdir -p "$LOG" "$W/fakebin" "$W/s3" "$W/toolchain" "$W/tmp"
export TMPDIR=$W/tmp

cleanup() {
  local -a anchors=()
  if [ -n "${S3_PID:-}" ]; then kill "$S3_PID" 2>/dev/null || true; fi
  docker rm -f $NAMES >/dev/null 2>&1 || true
  docker volume rm $VOLUMES >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  mapfile -t anchors < <(docker ps -aq --filter "label=$REHEARSAL_ANCHOR")
  if [ "${#anchors[@]}" -gt 0 ]; then docker rm -f "${anchors[@]}" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

# Bucket local : base et delta du vrai bundle, aucun accès distant.
BASE_PREFIX=$(jq -er '.reuse.s3Layers.basePrefix' "$BUNDLE_NEW/manifest.json")
PREFIX=$(jq -er '.reuse.s3Layers.prefix' "$BUNDLE_NEW/manifest.json")
BASE=$W/s3/$BASE_PREFIX
DELTA=$W/s3/$PREFIX
mkdir -p "$BASE/corpus" "$DELTA"
cp -a --reflink=auto "$BUNDLE_BASE/inputs" "$BASE/inputs"
cp -p --reflink=auto "$BUNDLE_BASE/toolchain.tar.zst" "$BASE/toolchain.tar.zst"
ln -s "$(realpath "$CORPUS_SRC")" "$BASE/corpus/deces-28M.ndjson.zst"
while IFS= read -r rel; do
  case "$rel" in ''|'#'*) continue ;; esac
  mkdir -p "$DELTA/$(dirname "$rel")"
  if [ "$rel" = corpus/deces-28M.ndjson.zst ]; then
    ln -s "$(realpath "$CORPUS_SRC")" "$DELTA/$rel"
  else
    ln "$BUNDLE_NEW/$rel" "$DELTA/$rel"
  fi
done < "$BUNDLE_NEW/upload-delta.txt"

( umask 077; printf '%s\n' BENCH_S3_ACCESS_KEY=BENCHFAKEKEY BENCH_S3_SECRET_KEY=benchfakesecret BENCH_S3_BUCKET=campaign-bench > "$W/s3.env" )
node "$B/fake-s3.mjs" --root "$W/s3" --port 0 --host "$S3_HOST" --state "$LOG/s3.json" > "$LOG/s3.log" 2>&1 &
S3_PID=$!
port=
for _ in $(seq 1 100); do
  port=$(sed -n 's/^fake-s3 \([0-9][0-9]*\).*/\1/p' "$LOG/s3.log" | head -1)
  [ -z "$port" ] || break
  sleep 0.1
done
[ -n "$port" ] || die "fake-s3 ne démarre pas"
S3_URL=http://$S3_HOST:$port

cat > "$W/fakebin/id" <<'SH'
#!/usr/bin/env bash
[ "${1:-}" != -u ] || { echo 0; exit; }
echo 'uid=0(root) gid=0(root)'
SH
for command in apt-get apt-mark systemctl systemd-run iptables ip6tables poweroff sync; do
  cat > "$W/fakebin/$command" <<'SH'
#!/usr/bin/env bash
printf '%s %s\n' "${0##*/}" "$*" >> "$FAKE_SYSTEM_LOG"
exit 0
SH
done
# Préserve chaque image dès son chargement réel face aux nettoyages d'images
# concurrents de la station (les conteneurs d'ancrage ne démarrent jamais).
cat > "$W/fakebin/docker" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
if [ "$1" != load ]; then exec "$REHEARSAL_DOCKER" "$@"; fi
"$REHEARSAL_DOCKER" "$@"
tag=$(jq -er --arg file "images/${3##*/}" '.images[] | select(.file == $file) | .tag' "$BENCH_ROOT/in/manifest.json")
"$REHEARSAL_DOCKER" create --pull=never --label "$REHEARSAL_ANCHOR" "$tag" >/dev/null
SH
chmod 755 "$W/fakebin/"*

# Graine « C » de 10k avec l'image et l'env du bundle G.
tar --zstd -xf "$BUNDLE_NEW/toolchain.tar.zst" -C "$W/toolchain"
SEED=$W/seed
mkdir -p "$SEED/in" "$SEED/out" "$SEED/run"
cp "$BUNDLE_NEW/manifest.json" "$SEED/in/manifest.json"
cp -al "$BUNDLE_NEW/inputs/surch" "$SEED/in/surch"
surch_image=$(jq -r '.surch.tag' "$BUNDLE_NEW/manifest.json")
surch_tar=$(jq -r --arg tag "$surch_image" '.images[] | select(.tag == $tag) | .file' "$BUNDLE_NEW/manifest.json")
timeout 900 docker load -i "$BUNDLE_NEW/inputs/$surch_tar" > "$LOG/load-surch.log" 2>&1
timeout 900 docker load -i "$BUNDLE_NEW/inputs/images/alpine_3.tar" > "$LOG/load-alpine.log" 2>&1
export SNAP_SOURCE_PATH=snap/c-rehearsal-g SNAP_SOURCE_NAME=snap-rehearsal-g
export SURCH_PORT=${SURCH_PORT_REH:-17710} ES_PORT=${ES_PORT_REH:-19210}
export CPUSET_SURCH=${CPUSET_SURCH:-1} CPUSET_ES=${CPUSET_ES:-0}
PATH="$W/toolchain/bin:$PATH" BENCH_ROOT="$SEED" BENCH_IN="$SEED/in" BENCH_OUT="$SEED/out" BENCH_RUN="$SEED/run" \
  NET="$NET" S3_ENV_FILE="$W/s3.env" S3_ENDPOINT="$S3_URL" EXPECT_COUNT=10000 \
  CORPUS_ZST="$SEED/in/$SLICE" RUN_E_AS_LIB=1 timeout 1800 bash -c '
    . "$1" --local
    load_s3
    write_surch_env
    network_up
    start_surch "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH"
    ingest_engine surch "$SURCH_URL"
    [ "$(count_of "$SURCH_URL" "$INDEX")" = "$EXPECT_COUNT" ] || exit 1
    lib_snapshot_surch
  ' _ "$B/run-e.sh" > "$LOG/seed.log" 2>&1 || die "graine 10k en échec"
docker rm -f bench-surch >/dev/null
docker volume rm bench-surch-data >/dev/null

listing() {
  AWS_ACCESS_KEY_ID=BENCHFAKEKEY AWS_SECRET_ACCESS_KEY=benchfakesecret AWS_REGION=fr-par \
    "$W/toolchain/bin/s5cmd" --endpoint-url "$S3_URL" ls -e "s3://campaign-bench/$SNAP_SOURCE_PATH/*" \
    | awk 'NF >= 4 {print $NF" "$(NF-1)" "$(NF-2)}' | sort
}
listing > "$LOG/snapshot-before.txt"
SNAP_SOURCE_OBJECTS=$(wc -l < "$LOG/snapshot-before.txt")
[ "$SNAP_SOURCE_OBJECTS" -gt 0 ] || die "snapshot de la graine vide"
SNAP_SOURCE_BYTES=$(awk '{s+=$(NF-1)} END{printf "%.0f",s}' "$LOG/snapshot-before.txt")
SNAP_SOURCE_LISTING_SHA256=$(sha256sum "$LOG/snapshot-before.txt" | cut -d' ' -f1)
export SNAP_SOURCE_OBJECTS SNAP_SOURCE_BYTES SNAP_SOURCE_LISTING_SHA256

# Seul S3_ENDPOINT change dans le user-data livré.
sed "s#^export S3_ENDPOINT=.*#export S3_ENDPOINT=$S3_URL#" "$BUNDLE_NEW/user-data-g.sh" > "$W/user-data-g.sh"
boot() {
  local root=$1 log=$2
  mkdir -p "$root/in/toolchain/bin" "$root/in/corpus"
  cp "$W/fakebin/"* "$root/in/toolchain/bin/"
  # Mêmes octets que dans le bucket, l'empreinte est vérifiée au bootstrap.
  ln -s "$(realpath "$CORPUS_SRC")" "$root/in/corpus/deces-28M.ndjson.zst"
  PATH="$root/in/toolchain/bin:$PATH" FAKE_SYSTEM_LOG="$LOG/system.log" BENCH_ROOT="$root" \
    S3_ENV_FILE="$W/s3.env" CORPUS_ZST="$root/in/$SLICE" EXPECT_COUNT=10000 SCALE_LABEL=10k \
    NET="$NET" DROP_CACHES_DRY=1 G_IDLE_S=1 G_BUDGET_S=180 T_READY=120 MEM_DISPO_UNITE=kio \
    timeout "${RUN_TIMEOUT_S:-3600}" bash "$W/user-data-g.sh" > "$log" 2>&1
}

since=$(date -u +%FT%TZ)
boot "$VM" "$LOG/boot.log" || die "user-data G en échec"
listing > "$LOG/snapshot-after.txt"
cmp -s "$LOG/snapshot-before.txt" "$LOG/snapshot-after.txt" || die "snapshot modifié par la restauration"
jq -e '.surch_source == "restore" and .intact_before and .unchanged_after' "$VM/out/snap-source.json" >/dev/null || die "snapshot non restauré"
[ "$(stat -c %a "$VM/in/private/realq/g-bodies.ndjson")" = 600 ] || die "mode du fichier privé"
BENCH_IN="$VM/in" BENCH_OUT="$VM/out" BENCH_RUN="$VM/run" bash "$VM/in/scripts/run-g.sh" --check-expected > "$LOG/expected.log" 2>&1
grep -q 'shutdown-refused-no-vm-proof' "$LOG/boot.log" || die "refus d'extinction absent (bundle antérieur au garde-fou ?)"
if grep -q 'systemctl poweroff' "$LOG/system.log"; then die "extinction demandée sans preuve de VM louée"; fi

COL=$W/collected
bash "$B/collect.sh" g --source "local:$DELTA" --once --since "$since" --expect-host "$(hostname)" --out "$COL" > "$LOG/collect.log" 2>&1
grep -q '^- Marker: DONE$' "$COL/g/destroy-order-g.md" || die "ordre de collecte sans DONE"
archive=$(jq -er '.archive.file' "$COL/g/DONE.json")
public=$COL/g/${archive%.tar.zst}
count=$(wc -l < "$BUNDLE_NEW/inputs/private/realq/g-bodies.ndjson")
jq -e --argjson n "$count" '.bodies == $n and (.envelopes | keys) == ["P1","P1t","P2","P3"]
  and (.envelopes.P1.containers | keys) == ["es","surch"]
  and (.envelopes.P2.containers | keys) == ["es","surch"]
  and (.envelopes.P3.containers | keys) == ["surch"]
  and (.envelopes.P1t.containers | keys) == ["surch"]
  and all(.envelopes[]; all(.containers[]; .stop_reason == "complete" and
     .drop_caches_simulated == true and .background_cpu_us_per_ms >= 0 and .measured_requests == ($n*3)
     and .cold.requests == $n and .cold.read_samples == $n and .cold.read_bytes >= 0))
  and all(.envelopes | to_entries[]; .key as $name | .value.containers.surch.env ==
      ({SURCH_SEARCH_QUEUE_CAPACITY:"1000",SURCH_SEARCH_QUEUE_BYTES:"104857600"}
       + (if $name == "P1t" then {SURCH_SEARCH_THREADS:"3"} else {} end)))' \
  "$public/g-summary.json" >/dev/null || die "synthèse G incomplète"
jq -se --argjson n "$count" 'length == ($n*24) and all(group_by([.engine,.envelope])[];
    map(.pass) == [["cold",1,2,3][] as $pass | range($n) | $pass]
    and all(.[0:$n][]; (.read_bytes | type) == "number" and (.cpu_us | type) == "number"))' \
  "$public/g-cpu.jsonl" >/dev/null || die "mesures publiques incomplètes"
if find "$public" -name g-bodies.ndjson | grep -q . || grep -rqs ZZRUNGSYNTHETIC "$public" "$LOG/boot.log"; then
  die "corps synthétiques dans les preuves publiques"
fi

if [ "${1:-}" != --skip-stale ]; then
  if boot "$W/second" "$LOG/stale.log"; then die "second démarrage accepté"; fi
  grep -q '^stale-bucket-state:' "$W/second/run/stop-reason" && [ -s "$DELTA/results/g/PARTIAL.json" ] \
    && [ ! -e "$W/second/out/phases.ndjson" ] || die "refus du préfixe peuplé non prouvé"
fi
printf 'PASS run-g.rehearsal.sh (10k, snapshot, user-data, cgroups et collecte : %s)\n' "$W"
