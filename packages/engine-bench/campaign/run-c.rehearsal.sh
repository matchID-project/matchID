#!/usr/bin/env bash
# run-c.rehearsal.sh — répétition L2 de la VM C à 10k, de bout en bout :
# le VRAI user-data-c.sh du bundle (seule la ligne S3_ENDPOINT est réécrite),
# un S3 local en couches comme le bucket réel, le vrai docker, les vraies
# images chargées depuis les archives du bundle (surch par digest), puis
# collect.sh, verdict.mjs --vms=c et un second démarrage sur un préfixe peuplé.
#
#   BUNDLE_NEW=<bundle19> BUNDLE_BASE=<bundle17> ./run-c.rehearsal.sh [--work DIR] [--skip-stale]
#
# Ce que la répétition affirme (leçon de B' : jamais de VM sur un chemin non
# répété) :
#   - couches S3 : la base `campaign-v1` (objets du bundle repris, outillage,
#     corpus) puis le delta `campaign-v1-c` (upload-delta.txt) par-dessus ;
#     manifest-verify passe sur l'union ; le corpus vient de CORPUS_KEY ;
#   - bootstrap : 8 étapes, docker load réel des 6 archives, identité des
#     images (surch = digest épinglé, étiquette de révision = commit) ;
#   - run-c.sh : ingest, idle, parity, es-load, surch-load + échelle surch,
#     snapshot, restauration, charge et parité restaurées, échelle ES, pack,
#     poussée sous campaign-v1-c/results/c/ ;
#   - vidage des caches : chemin réel exercé par DROP_CACHES_DRY=1 (pas de
#     root sur la station), chaque vidage inscrit « simulé » ;
#   - collect.sh c (préfixe campaign-v1-c par défaut) puis verdict.mjs --vms=c ;
#   - garde d'état hérité : un second démarrage voit results/c/ peuplé,
#     refuse, emballe via stop.sh et pousse PARTIAL.json.
#
# Factices (la station ne peut pas les fournir sans root) : id, apt-get,
# apt-mark, systemctl, systemd-run, iptables, ip6tables, poweroff. Ils sont
# déposés dans $VM/in/toolchain/bin, premier du PATH que le user-data exporte :
# AUCUN `systemctl poweroff` réel ne peut partir de la station.
# Rien sous /tmp, aucune valeur de secret (s3.env factice), jamais de prune :
# seuls les conteneurs, volumes et réseau bench-* / engine-bench-ext-* créés
# ici sont retirés à la fin.
set -uo pipefail
export LC_ALL=C

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || true
fi
BENCH_CACHE=${BENCH_CACHE:?BENCH_CACHE introuvable : passer BENCH_CACHE=...}
BUNDLE_NEW=${BUNDLE_NEW:-$BENCH_CACHE/campaign-v1/bundle19}
BUNDLE_BASE=${BUNDLE_BASE:-$BENCH_CACHE/campaign-v1/bundle}
CORPUS_SRC=${CORPUS_SRC:-$HOME/surch-bench-data/deces-28M.ndjson.zst}
W=$BENCH_CACHE/campaign-v1/rehearsal-c
SKIP_STALE=0
S3_HOST=${S3_HOST:-172.17.0.1}
RUN_TIMEOUT_S=${RUN_TIMEOUT_S:-7200}

while [ $# -gt 0 ]; do
  case "$1" in
    --work=*) W=${1#*=} ;;
    --work) shift; W=${1:-} ;;
    --skip-stale) SKIP_STALE=1 ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) printf 'option inconnue : %s\n' "$1" >&2; exit 2 ;;
  esac
  shift
done
case "$W" in
  "$BENCH_CACHE"/*) ;;
  *) printf 'répertoire de travail hors de BENCH_CACHE refusé : %s\n' "$W" >&2; exit 2 ;;
esac

RC=0
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
note() { printf 'note   %s\n' "$*"; }
die() { printf 'ARRET  %s\n' "$*"; exit 1; }

for f in manifest.json user-data-c.sh upload-delta.txt toolchain.tar.zst; do
  [ -s "$BUNDLE_NEW/$f" ] || die "bundle neuf incomplet : $BUNDLE_NEW/$f"
done
[ -s "$BUNDLE_BASE/manifest.json" ] || die "bundle de base introuvable : $BUNDLE_BASE/manifest.json"
[ -s "$CORPUS_SRC" ] || die "corpus introuvable : $CORPUS_SRC"

# ---- 0. station : rien d'une autre session, place disque ---------------------
leftovers=$(docker ps -a --format '{{.Names}}' | grep -E '^(bench-|engine-bench-ext-)' || true)
[ -z "$leftovers" ] || die "conteneurs déjà présents (autre répétition ?) : $(echo "$leftovers" | tr '\n' ' ')"
vols=$(docker volume ls -q | grep -E '^bench-' || true)
[ -z "$vols" ] || die "volumes bench-* déjà présents : $(echo "$vols" | tr '\n' ' ')"
avail=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
[ "${avail:-0}" -ge 50 ] || die "${avail} Go libres sur / < 50 Go"
note "station : ${avail} Go libres, aucun conteneur bench-*"

rm -rf "$W"
mkdir -p "$W/s3" "$W/log" "$W/home/.docker" "$W/fakebin"
LOGD=$W/log
S3R=$W/s3
BASE=$S3R/campaign-v1
NEWP=$S3R/campaign-v1-c
VM=$W/vm
export FAKELOG=$LOGD

# ---- 1. factices -------------------------------------------------------------
mkfake() { cat > "$W/fakebin/$1"; chmod 755 "$W/fakebin/$1"; }
mkfake id <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in -u) echo 0 ;; *) echo "uid=0(root) gid=0(root)" ;; esac
EOF
mkfake apt-get <<'EOF'
#!/usr/bin/env bash
printf 'apt-get %s\n' "$*" >> "$FAKELOG/apt.log"; exit 0
EOF
mkfake apt-mark <<'EOF'
#!/usr/bin/env bash
printf 'apt-mark %s\n' "$*" >> "$FAKELOG/apt.log"; exit 0
EOF
mkfake systemctl <<'EOF'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "$FAKELOG/systemctl.log"
case "${1:-}" in show) printf '2026-12-08 10:00:00 UTC\n' ;; esac
exit 0
EOF
mkfake systemd-run <<'EOF'
#!/usr/bin/env bash
printf 'systemd-run %s\n' "$*" >> "$FAKELOG/systemd-run.log"; exit 0
EOF
mkfake iptables <<'EOF'
#!/usr/bin/env bash
printf 'iptables %s\n' "$*" >> "$FAKELOG/iptables.log"
case "${1:-}" in
  -C) exit 1 ;;
  -S) printf -- '-A DOCKER-USER -d 169.254.169.254/32 -j DROP\n-A DOCKER-USER -d 169.254.42.42/32 -j DROP\n' ;;
esac
exit 0
EOF
mkfake ip6tables <<'EOF'
#!/usr/bin/env bash
printf 'ip6tables %s\n' "$*" >> "$FAKELOG/iptables.log"
case "${1:-}" in -C) exit 1 ;; -S) printf -- '-A DOCKER-USER -d fd00:42::42/128 -j DROP\n' ;; esac
exit 0
EOF
mkfake poweroff <<'EOF'
#!/usr/bin/env bash
printf 'poweroff %s\n' "$*" >> "$FAKELOG/poweroff.log"; exit 0
EOF
place_fakes() { # place_fakes <racine VM>
  mkdir -p "$1/in/toolchain/bin"
  cp -f "$W/fakebin/"* "$1/in/toolchain/bin/"
}
# Le plugin compose est propre à l'utilisateur (~/.docker/cli-plugins).
[ -d "$HOME/.docker/cli-plugins" ] && ln -s "$HOME/.docker/cli-plugins" "$W/home/.docker/cli-plugins"

# ---- 2. bucket local en couches ----------------------------------------------
# Base : ce que bundle 17 a publié sous campaign-v1 (liens durs, aucun octet
# copié). Préfixe neuf : exactement les objets de upload-delta.txt du bundle 18.
mkdir -p "$BASE/corpus" "$NEWP"
cp -al "$BUNDLE_BASE/inputs" "$BASE/inputs" || die "liens durs de la base impossibles"
ln "$BUNDLE_BASE/manifest.json" "$BASE/manifest.json"
ln "$BUNDLE_BASE/toolchain.tar.zst" "$BASE/toolchain.tar.zst"
ln "$CORPUS_SRC" "$BASE/corpus/deces-28M.ndjson.zst" 2>/dev/null || ln -s "$CORPUS_SRC" "$BASE/corpus/deces-28M.ndjson.zst"
n=0
while IFS= read -r rel; do
  case "$rel" in ''|'#'*) continue ;; esac
  [ -s "$BUNDLE_NEW/$rel" ] || { fail "objet du delta absent du bundle : $rel"; continue; }
  mkdir -p "$NEWP/$(dirname "$rel")"
  ln "$BUNDLE_NEW/$rel" "$NEWP/$rel"
  n=$((n + 1))
done < "$BUNDLE_NEW/upload-delta.txt"
ok "bucket local : base campaign-v1 = bundle de base ($(find "$BASE" -type f | wc -l) objets), delta campaign-v1-c = $n objets de upload-delta.txt"

# s3.env factice : mêmes noms que le vrai, valeurs inventées, jamais affichées.
( umask 077; printf 'BENCH_S3_ACCESS_KEY=BENCHFAKEKEY\nBENCH_S3_SECRET_KEY=benchfakesecret\nBENCH_S3_BUCKET=campaign-bench\n' > "$W/s3.env" )

# ---- 3. S3 local joignable des conteneurs (snapshot surch) --------------------
node "$B/fake-s3.mjs" --root "$S3R" --port 0 --host "$S3_HOST" --state "$LOGD/s3.log" > "$LOGD/fake-s3.out" 2>&1 &
S3_PID=$!
port=
for _ in $(seq 1 100); do
  port=$(sed -n 's/^fake-s3 \([0-9][0-9]*\).*/\1/p' "$LOGD/fake-s3.out" 2>/dev/null | head -1)
  [ -n "$port" ] && break
  sleep 0.1
done
[ -n "$port" ] || die "fake-s3 ne démarre pas : $(head -3 "$LOGD/fake-s3.out")"
S3_URL=http://$S3_HOST:$port
note "fake-s3 : $S3_URL (racine $S3R)"

cleanup_docker() {
  local c v
  c=$(docker ps -a --format '{{.Names}}' | grep -E '^(bench-|engine-bench-ext-)' || true)
  [ -n "$c" ] && docker rm -f $c > /dev/null 2>&1
  v=$(docker volume ls -q | grep -E '^(bench-|engine-bench-ext-)' || true)
  [ -n "$v" ] && docker volume rm $v > /dev/null 2>&1
  docker network ls --format '{{.Name}}' | grep -E '^(bench-net|engine-bench-ext-)' | while read -r net; do docker network rm "$net" > /dev/null 2>&1; done
  return 0
}
on_exit() { [ -n "${S3_PID:-}" ] && kill "$S3_PID" 2>/dev/null; cleanup_docker; }
trap on_exit EXIT

# ---- 4. le vrai user-data, seul l'endpoint change ----------------------------
UD=$W/user-data-c.sh
sed "s#^export S3_ENDPOINT=.*#export S3_ENDPOINT=$S3_URL#" "$BUNDLE_NEW/user-data-c.sh" > "$UD"
d=$(diff "$BUNDLE_NEW/user-data-c.sh" "$UD" | grep -c '^[<>]')
[ "$d" = 2 ] && ok "user-data-c.sh du bundle : une seule ligne réécrite (S3_ENDPOINT)" || fail "user-data réécrit sur $d lignes"
note "user-data-c.sh : sha256 $(sha256sum "$BUNDLE_NEW/user-data-c.sh" | cut -d' ' -f1), $(stat -c %s "$BUNDLE_NEW/user-data-c.sh") octets"

boot() { # boot <racine VM> <journal>
  local root=$1 out=$2
  place_fakes "$root"
  # Garde-fou : chaque nom factice doit être résolu dans le PATH que le
  # user-data exporte, jamais le binaire de la station.
  local p="$root/in/toolchain/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" b
  for b in systemctl poweroff id systemd-run apt-get iptables; do
    [ "$(PATH=$p command -v "$b")" = "$root/in/toolchain/bin/$b" ] || die "factice $b non prioritaire dans le PATH du user-data"
  done
  [ "$(PATH=$p command -v docker)" != "$root/in/toolchain/bin/docker" ] || die "docker factice : la répétition exige le vrai docker"
  env -i \
    PATH="$W/fakebin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    FAKELOG="$LOGD" HOME="$W/home" BENCH_ROOT="$root" S3_ENV_FILE="$W/s3.env" \
    CORPUS_ZST="$root/in/surch/tests/matchid_compat/deces/slice-10000-backend.ndjson.gz" \
    EXPECT_COUNT=10000 SCALE_LABEL=10k IDLE_S=30 CPUSET_ES=30 CPUSET_SURCH=31 \
    T_READY=180 SQUEEZE_MIN_TIMEOUT_S=300 DROP_CACHES_DRY=1 MEM_DISPO_UNITE=kio \
    timeout "$RUN_TIMEOUT_S" bash "$UD" > "$out" 2>&1
}

T_START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
t0=$(date -u +%s)
boot "$VM" "$LOGD/boot.out"; rc=$?
note "user-data + run-c : sortie $rc en $(( $(date -u +%s) - t0 )) s (journal $LOGD/boot.out)"
[ "$rc" -eq 0 ] && ok "user-data-c.sh va au bout (bootstrap + run-c.sh)" || fail "user-data-c.sh sort en $rc : $(tail -3 "$LOGD/boot.out" | tr '\n' ' ')"

# ---- 5. bootstrap ----------------------------------------------------------------
for step in layout timer packages s3env toolchain inputs images run; do
  [ -e "$VM/run/steps/$step.done" ] && ok "bootstrap : étape $step" || fail "bootstrap : étape $step sans marque"
done
grep -q "s3 GET /campaign-bench/campaign-v1/toolchain.tar.zst\|GET .*campaign-v1/toolchain.tar.zst" "$LOGD/s3.log" \
  && ok "outillage lu sous la base (TOOLCHAIN_KEY=campaign-v1/…)" || fail "outillage : $(grep -m1 toolchain "$LOGD/s3.log")"
grep -q 'GET .*campaign-v1/corpus/deces-28M.ndjson.zst' "$LOGD/s3.log" \
  && ok "corpus lu sous la base (CORPUS_KEY=campaign-v1/…)" || fail "corpus : $(grep -m1 corpus "$LOGD/s3.log")"
cmp -s "$VM/in/scripts/run-c.sh" "$BUNDLE_NEW/inputs/scripts/run-c.sh" && cmp -s "$VM/in/scripts/bootstrap.sh" "$BUNDLE_NEW/inputs/scripts/bootstrap.sh" \
  && ok "delta appliqué par-dessus la base (scripts du bundle neuf)" || fail "scripts de la base non remplacés par le delta"
grep -q 'bilan: .* 0 mismatch' "$VM/out/manifest-check.txt" 2>/dev/null \
  && ok "manifest-verify sur l'union base + delta : $(grep 'bilan:' "$VM/out/manifest-check.txt")" || fail "manifest-verify : $(tail -2 "$VM/out/manifest-check.txt" 2>/dev/null)"
jq -e '(.images | length) == 6 and ([.images[] | select(.verdict | startswith("ok") | not)] | length == 0)' "$VM/out/image-identity.json" > /dev/null 2>&1 \
  && ok "identité des 6 images (docker load réel) : $(jq -r '[.images[].verdict] | join(",")' "$VM/out/image-identity.json")" \
  || fail "identité des images : $(jq -c '[.images[] | {tag, verdict}]' "$VM/out/image-identity.json" 2>/dev/null)"
[ -s "$NEWP/results/c/BOOT.json" ] && ok "BOOT.json sous campaign-v1-c/results/c/" || fail "BOOT.json absent de campaign-v1-c/results/c/"
[ ! -e "$BASE/results" ] && ok "rien écrit sous la base campaign-v1" || fail "écriture sous campaign-v1 : $(find "$BASE/results" -type f | head -2)"

# ---- 6. run-c.sh, phase par phase ------------------------------------------------
OUT=$VM/out
for ph in ingest idle parity es-load surch-load surch-service surch-snapshot surch-restore surch-restored-load restored-parity es-squeeze pack; do
  jq -s -e --arg p "$ph" 'any(.[]; .phase == $p)' "$OUT/phases.ndjson" > /dev/null 2>&1 \
    && ok "phase $ph" || fail "phase $ph absente de phases.ndjson"
done
jq -r 'select(.phase != null) | .phase' "$OUT/phases.ndjson" 2>/dev/null | tr '\n' ' ' > "$LOGD/phases.txt"
note "phases : $(cat "$LOGD/phases.txt")"
jq -e '.rounds >= 1 and .search.all.count > 0' "$OUT/load-es.json" > /dev/null 2>&1 && ok "es-load : load-es.json fusionné ($(jq -r '.rounds' "$OUT/load-es.json") rounds)" || fail "load-es.json"
jq -e '.rounds >= 1 and .search.all.count > 0' "$OUT/load-surch.json" > /dev/null 2>&1 && ok "surch-load : load-surch.json fusionné" || fail "load-surch.json"
jq -e '.rounds >= 1 and .search.all.count > 0' "$OUT/load-surch-restored.json" > /dev/null 2>&1 && ok "charge restaurée : load-surch-restored.json" || fail "load-surch-restored.json"
for e in es surch; do
  jq -e '.protocol_id == "c-cache-charged-v1" and (.steps | length) >= 2 and .cache_protocol.steps_drop_simulated >= 1 and .cache_protocol.drop_applied_all == false' "$OUT/squeeze-$e.json" > /dev/null 2>&1 \
    && ok "échelle $e : $(jq -c '{mode, order_tested_mib, floor_mib, stopped_by, simulated:.cache_protocol.steps_drop_simulated}' "$OUT/squeeze-$e.json")" \
    || fail "échelle $e : $(jq -c '{order_tested_mib, floor_mib, stopped_by, cache_protocol}' "$OUT/squeeze-$e.json" 2>/dev/null | cut -c1-300)"
done
jq -se 'length >= 4 and all(.[]; .simulated == true and .applied == true)' "$OUT/cache-vidages.txt" > /dev/null 2>&1 \
  && ok "vidages : $(wc -l < "$OUT/cache-vidages.txt") inscrits, tous simulés (DROP_CACHES_DRY=1)" || fail "cache-vidages.txt : $(head -2 "$OUT/cache-vidages.txt" 2>/dev/null)"
RID=$(sed -n 's/^RUN_ID=//p' "$VM/run/bench.env" 2>/dev/null | head -1)
[ -n "$RID" ] && [ -n "$(find "$S3R/snap/c-$RID" -type f 2>/dev/null | head -1)" ] \
  && ok "snapshot surch sous snap/c-$RID ($(find "$S3R/snap/c-$RID" -type f | wc -l) objets)" || fail "snapshot absent de snap/c-$RID"
nres=$(find "$OUT" -maxdepth 2 -name "*restored*" -type f | grep -vc load-surch-restored)
[ "$nres" -ge 1 ] && ok "parité restaurée : $nres fichier(s) *restored* hors charge" || fail "parité restaurée sans trace"
jq -e '.applied_to_every_surch_container.SURCH_IDMAP_DISK == "1" and .applied_to_every_surch_container.SURCH_PREFIX_DISK == "1"' "$OUT/surch-env.json" > /dev/null 2>&1 \
  && ok "env surch : SURCH_IDMAP_DISK=1 et SURCH_PREFIX_DISK=1 dans chaque conteneur" || fail "surch-env.json : $(jq -c '.applied_to_every_surch_container' "$OUT/surch-env.json" 2>/dev/null)"
# Bundle 19 (image M3 508ff2a) : gardes de la VM C.
jq -e '.applied_to_every_surch_container.RUST_LOG == "warn,surch_api=info"' "$OUT/surch-env.json" > /dev/null 2>&1 \
  && ok "env surch : RUST_LOG=warn,surch_api=info (manifeste) dans chaque conteneur" || fail "RUST_LOG : $(jq -c '.applied_to_every_surch_container.RUST_LOG' "$OUT/surch-env.json" 2>/dev/null)"
jq -e '.status == "ok" and .legs_checked >= 4 and .legs_ok == .legs_checked
       and ([.legs[].leg] | index("surch-load") != null and index("surch-service") != null and index("surch-restored") != null)
       and ([.legs[].leg | select(startswith("squeeze-surch-"))] | length) >= 1' "$OUT/surch-index-reopen.json" > /dev/null 2>&1 \
  && ok "réouverture : $(jq -r '[.legs[] | "\(.leg)=\(.reopen_lines)"] | join(" ")' "$OUT/surch-index-reopen.json"), prefix_postings_on_disk=true id_maps_on_disk=true partout" \
  || fail "réouverture : $(jq -c '{status, legs_ok, legs_checked, flagged_legs}' "$OUT/surch-index-reopen.json" 2>/dev/null)"
jq -e '.status == "ok" and .order.snapshot_before_restore == true and .order.snapshot_after_restore == false and .snapshot_refused_after_restore == 0
       and .volume_legs_ok == (.volume_legs | length) and (.volume_legs | length) >= 4
       and .restored_parity_proxy.non_read == [] and .restored_parity_proxy.exchanges > 0' "$OUT/surch-readonly.json" > /dev/null 2>&1 \
  && ok "lecture seule : snapshot avant restauration, $(jq -r '.volume_legs | length' "$OUT/surch-readonly.json") volume(s) inchangé(s), parité restaurée $(jq -r '.restored_parity_proxy.exchanges' "$OUT/surch-readonly.json") requête(s) toutes en lecture" \
  || fail "lecture seule : $(jq -c '{status, flagged, order}' "$OUT/surch-readonly.json" 2>/dev/null | cut -c1-300)"
jq -e '.ok == true and (.es_corpora | length) == 2 and .parity_cases.ok == true' "$OUT/corpus-guard.json" > /dev/null 2>&1 \
  && ok "garde des corpus : $(jq -r '[.es_corpora[] | "\(.file | split("/") | last) \(.prefix_lengths | tostring)"] | join(" ; ")' "$OUT/corpus-guard.json"), cas de parité $(jq -c '.parity_cases.predicted_prefix_lengths' "$OUT/corpus-guard.json")" \
  || fail "corpus-guard.json : $(jq -c '{ok, p:.parity_cases.violations}' "$OUT/corpus-guard.json" 2>/dev/null | cut -c1-300)"
jq -e '.status == "ok" and (.sources | length) == 3 and .out_of_bounds == []' "$OUT/corpus-guard-observed.json" > /dev/null 2>&1 \
  && ok "préfixes vus aux proxies : $(jq -c '[.sources[] | {(.label): .prefixes}] | add' "$OUT/corpus-guard-observed.json")" \
  || fail "corpus-guard-observed.json : $(jq -c '{status, out_of_bounds, n:(.sources | length)}' "$OUT/corpus-guard-observed.json" 2>/dev/null)"
jq -se '[.[] | select(.kind == "container")] | length > 0 and all(.[]; (.pgmajfault | type) == "number")' "$OUT/sampler.ndjson" > /dev/null 2>&1 \
  && ok "sampler : pgmajfault (memory.stat) sur chaque ligne de conteneur" || fail "sampler.ndjson sans pgmajfault"
jq -e '[.steps[] | select(.from == "squeeze") | .cache.cgroup_after_load.pgmajfault | type] | length > 0 and all(.[]; . == "number")' "$OUT/squeeze-surch.json" > /dev/null 2>&1 \
  && ok "paliers surch : anon, file et pgmajfault avant/après (cgroup memory.stat)" || fail "paliers surch sans pgmajfault : $(jq -c '[.steps[].cache.cgroup_after_load]' "$OUT/squeeze-surch.json" 2>/dev/null | cut -c1-200)"
jq -e '[.conteneurs[] | .total.pgmajfault_delta] | any(type == "number")' "$OUT/memoire.json" > /dev/null 2>&1 \
  && ok "memoire.json : pgmajfault_delta par conteneur" || fail "memoire.json sans pgmajfault_delta"
BENCH_ROOT="$VM" BENCH_IN="$VM/in" BENCH_OUT="$VM/out" BENCH_RUN="$VM/run" bash "$VM/in/scripts/run-c.sh" --check-expected > "$LOGD/check-expected.out" 2>&1 \
  && ok "contrat expected-files-c.txt : complet" || fail "contrat : $(tail -2 "$LOGD/check-expected.out")"

# ---- 7. poussée, emballage, extinction factice -----------------------------------
D=$NEWP/results/c
[ -s "$D/DONE.json" ] && ok "DONE.json poussé sous campaign-v1-c/results/c/ ($(jq -c '{marker, lastPhase, scale, expectCount, missing:.expectedFiles.missing}' "$D/DONE.json"))" \
  || fail "DONE.json absent ($(ls "$D" 2>/dev/null | tr '\n' ' '))"
tarball=$(jq -r '.archive.file // empty' "$D/DONE.json" 2>/dev/null)
[ -n "$tarball" ] && [ -s "$D/$tarball" ] && [ "$(cut -d' ' -f1 < "$D/$tarball.sha256")" = "$(sha256sum "$D/$tarball" | cut -d' ' -f1)" ] \
  && ok "archive $tarball et son .sha256 cohérents" || fail "archive poussée incohérente"
grep -q 'shutdown-refused-no-vm-proof' "$LOGD/boot.out" && ! grep -q 'poweroff' "$LOGD/systemctl.log" 2>/dev/null \
  && ok "extinction refusée sans preuve de VM louée" || fail "refus d'extinction absent (bundle antérieur au garde-fou ?)"
if grep -F '/tmp/' "$VM/out/bootstrap.log" 2>/dev/null | grep -vF "$BENCH_CACHE" | grep -q .; then fail "/tmp mentionné hors racine"; else ok "aucun chemin /tmp hors de la racine du banc"; fi

# ---- 8. collect.sh puis verdict.mjs --vms=c --------------------------------------
COL=$W/collected
timeout 300 bash "$B/collect.sh" c --source "local:$NEWP" --once --since "$T_START" --expect-host "$(hostname)" --out "$COL" > "$LOGD/collect.out" 2>&1; rc=$?
[ "$rc" -eq 0 ] && grep -q '^- Marker: DONE$' "$COL/c/destroy-order-c.md" 2>/dev/null \
  && ok "collect.sh c : DONE, empreinte vérifiée, ordre de destruction bench-engine-2026-12-c" || fail "collect.sh c : sortie $rc ($(tail -2 "$LOGD/collect.out" | tr '\n' ' '))"
timeout 600 node "$B/verdict.mjs" --results "$COL" --vms=c --out "$W/verdict" > "$LOGD/verdict.out" 2>&1; rc=$?
note "verdict.mjs --vms=c : sortie $rc"
sed -n '1,12p' "$LOGD/verdict.out"
grep -qE '^verdict.mjs : (GO|NO-GO|INCONCLUSIVE|OPEN)' "$LOGD/verdict.out" && ok "verdict.mjs --vms=c rend une décision lisible" || fail "verdict.mjs : $(head -3 "$LOGD/verdict.out")"
grep -rqs 'simulé' "$W/verdict" "$LOGD/verdict.out" && ok "verdict : plancher refusé sur vidages simulés (attendu en répétition)" || fail "verdict : vidage simulé non relevé"

# ---- 9. second démarrage : préfixe peuplé, refus, PARTIAL ------------------------
if [ "$SKIP_STALE" = 0 ]; then
  VM2=$W/vm-stale
  : > "$LOGD/systemctl.log"
  before=$(ls "$D" | wc -l)
  boot "$VM2" "$LOGD/boot-stale.out"; rc=$?
  reason=$(cat "$VM2/run/stop-reason" 2>/dev/null || true)
  case "$rc:$reason" in
    0:*) fail "second démarrage accepté sur campaign-v1-c/results/c/ peuplé" ;;
    *stale-bucket-state*) ok "garde d'état hérité : $reason" ;;
    *) fail "refus pour une autre raison : '$reason' (sortie $rc)" ;;
  esac
  [ -s "$D/PARTIAL.json" ] && ok "refus emballé par stop.sh : PARTIAL.json poussé ($(ls "$D" | wc -l) objets, $before avant)" || fail "PARTIAL.json non poussé"
  for _ in $(seq 1 120); do grep -q 'shutdown-refused-no-vm-proof' "$LOGD/boot-stale.out" && break; sleep 1; done
  grep -q 'shutdown-refused-no-vm-proof' "$LOGD/boot-stale.out" && ! grep -q 'poweroff' "$LOGD/systemctl.log" 2>/dev/null \
    && ok "extinction refusée après poussée (pas de preuve de VM louée)" || fail "refus d'extinction absent après l'état hérité"
  [ ! -e "$VM2/out/phases.ndjson" ] && ok "aucune phase de mesure lancée au second démarrage" || fail "le runner a démarré malgré le refus"
fi

df --output=avail -BG / | tail -1 | tr -dc '0-9' > "$LOGD/df.txt"
note "disque libre après répétition : $(cat "$LOGD/df.txt") Go"
if [ "$RC" -eq 0 ]; then printf 'PASS run-c.rehearsal.sh (%s)\n' "$W"; else printf 'FAIL run-c.rehearsal.sh — voir %s\n' "$W"; fi
exit "$RC"
