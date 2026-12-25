#!/usr/bin/env bash
# run-e.rehearsal.sh — répétition L2 de la VM E à 10k, de bout en bout :
# le VRAI user-data-e.sh du bundle (seule la ligne S3_ENDPOINT est réécrite),
# un S3 local en couches comme le bucket réel, le vrai docker, les vraies
# images chargées depuis les archives du bundle, puis collect.sh, verdict.mjs
# --vms=e et un second démarrage sur un préfixe peuplé.
#
#   BUNDLE_NEW=<bundle21> BUNDLE_BASE=<bundle17> ./run-e.rehearsal.sh [--work DIR] [--skip-stale]
#
# Ce que la répétition affirme, en plus de celle de C :
#   - snapshot « de C » : une graine 10k prise avec la même image et le même env
#     sous snap/c-rehearsal-e, liste figée passée au runner comme celle de C ;
#     la VM la vérifie, la restaure en LECTURE SEULE, n'écrit rien dessous ;
#   - sonde S3 par plages (1/4/8/16 flux) sur le corpus du bucket local ;
#   - échelles à référence (palier de référence 10240 MiB, montée ou descente) ;
#   - requêtes réelles : l'échantillon du bundle (données personnelles) est
#     rejoué contre ES puis surch ; ses valeurs restent dans l'archive privée,
#     poussée sous results/e/private/, et AUCUNE n'apparaît dans l'archive des
#     preuves ni dans les journaux (contrôle par comptes) ;
#   - F1 (témoins dans la parité restaurée), F3 (délai client du cas lourd).
#
# Factices (la station ne peut pas les fournir sans root) : id, apt-get,
# apt-mark, systemctl, systemd-run, iptables, ip6tables, poweroff. Ils sont
# déposés dans $VM/in/toolchain/bin, premier du PATH que le user-data exporte :
# AUCUN `systemctl poweroff` réel ne peut partir de la station.
# Rien sous /tmp, aucune valeur de secret (s3.env factice), jamais de prune :
# seuls les conteneurs, volumes et réseau bench-* / engine-bench-ext-* créés
# ici sont retirés à la fin. Répertoire de travail à supprimer après usage
# (il contient l'échantillon des requêtes réelles).
set -uo pipefail
export LC_ALL=C

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || true
fi
BENCH_CACHE=${BENCH_CACHE:?BENCH_CACHE introuvable : passer BENCH_CACHE=...}
BUNDLE_NEW=${BUNDLE_NEW:-$BENCH_CACHE/campaign-v1/bundle21}
BUNDLE_BASE=${BUNDLE_BASE:-$BENCH_CACHE/campaign-v1/bundle}
CORPUS_SRC=${CORPUS_SRC:-$HOME/surch-bench-data/deces-28M.ndjson.zst}
W=$BENCH_CACHE/campaign-v1/rehearsal-e
SKIP_STALE=0
S3_HOST=${S3_HOST:-172.17.0.1}
RUN_TIMEOUT_S=${RUN_TIMEOUT_S:-7200}
# Port ES de la répétition : 19200 peut être pris sur la station (port-forward
# d'une autre session) ; la VM, elle, garde 19200.
ES_PORT_REH=${ES_PORT_REH:-19210}
# Plancher de disque libre (Go) : sous ce seuil, la répétition s'arrête.
DISK_MIN_G=${DISK_MIN_G:-48}

while [ $# -gt 0 ]; do
  case "$1" in
    --work=*) W=${1#*=} ;;
    --work) shift; W=${1:-} ;;
    --skip-stale) SKIP_STALE=1 ;;
    -h|--help) awk 'NR > 1 && !/^#/ {exit} NR > 1 {print}' "${BASH_SOURCE[0]}"; exit 0 ;;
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

for f in manifest.json user-data-e.sh upload-delta.txt toolchain.tar.zst inputs/private/realq/es-requests.ndjson; do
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
[ "${avail:-0}" -ge "${DISK_START_G:-50}" ] || die "${avail} Go libres sur / < ${DISK_START_G:-50} Go"
note "station : ${avail} Go libres, aucun conteneur bench-*"

rm -rf "${W:?}"
mkdir -p "$W/s3" "$W/log" "$W/home/.docker" "$W/fakebin"
LOGD=$W/log
S3R=$W/s3
BASE=$S3R/campaign-v1
NEWP=$S3R/campaign-v1-e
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
ok "bucket local : base campaign-v1 = bundle de base ($(find "$BASE" -type f | wc -l) objets), delta campaign-v1-e = $n objets de upload-delta.txt"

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
on_exit() {
  [ -n "${S3_PID:-}" ] && kill "$S3_PID" 2>/dev/null
  cleanup_docker
  local a
  for a in $(docker ps -a --format '{{.Names}}' | grep -E '^anchor-e21-' || true); do docker rm "$a" > /dev/null 2>&1; done
  return 0
}
trap on_exit EXIT

# ---- 3b. snapshot « de C » à 10k : graine du préfixe snap/ ---------------------
# La VM E restaure le snapshot surch de la VM C au lieu de réingérer. Ici, un
# snapshot 10k est pris avec la MÊME image et le même env (fonctions réelles de
# run-e.sh en bibliothèque), puis sa liste (`s5cmd ls -e`) est figée comme celle
# de C dans run-e.sh ; conteneur et volume sont retirés avant le démarrage.
SEED=$W/seed
mkdir -p "$SEED/out" "$SEED/run"
cp -al "$BUNDLE_NEW/inputs" "$SEED/in" || die "liens durs de la graine impossibles"
cp "$BUNDLE_NEW/manifest.json" "$SEED/in/manifest.json"   # image et env surch du manifeste, comme sur la VM
surch_tar=$(ls "$BUNDLE_NEW"/inputs/images/campaign-v1_surch_sha-*.tar | head -1)
timeout 900 docker load -i "$surch_tar" > /dev/null || die "docker load de l'image surch (graine) en échec"
timeout 900 docker load -i "$BUNDLE_NEW/inputs/images/alpine_3.tar" > /dev/null || die "docker load de alpine:3 (graine) en échec"
SNAP_SEED_PATH=snap/c-rehearsal-e
SNAP_SEED_NAME=snap-rehearsal-e
env -i PATH="$W/fakebin:$PATH" HOME="$W/home" BENCH_ROOT="$SEED" BENCH_IN="$SEED/in" BENCH_OUT="$SEED/out" BENCH_RUN="$SEED/run" \
    S3_ENV_FILE="$W/s3.env" S3_ENDPOINT="$S3_URL" S3_REGION=fr-par S3_PREFIX=campaign-v1-e RUN_D_AS_LIB=1 RUN_E_AS_LIB=1 \
    SNAP_SOURCE_PATH="$SNAP_SEED_PATH" SNAP_SOURCE_NAME="$SNAP_SEED_NAME" EXPECT_COUNT=10000 CPUSET_SURCH=31 \
    CORPUS_ZST="$SEED/in/surch/tests/matchid_compat/deces/slice-10000-backend.ndjson.gz" \
    timeout 1800 bash -c '
      . "$BENCH_IN/scripts/run-e.sh" || exit 90
      load_s3 && write_surch_env && network_up \
        && start_surch "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" \
        && ingest_engine surch "$SURCH_URL" \
        && lib_snapshot_surch
    ' > "$LOGD/seed.out" 2>&1; rc=$?
docker rm -f bench-surch > /dev/null 2>&1; docker volume rm bench-surch-data > /dev/null 2>&1
[ "$rc" -eq 0 ] && [ -n "$(find "$S3R/$SNAP_SEED_PATH" -type f 2>/dev/null | head -1)" ] \
  && ok "graine : snapshot surch 10k sous $SNAP_SEED_PATH ($(find "$S3R/$SNAP_SEED_PATH" -type f | wc -l) objets, même image et même env que la VM)" \
  || die "graine : snapshot 10k en échec (sortie $rc, $(tail -3 "$LOGD/seed.out" | tr '\n' ' '))"
AWS_ACCESS_KEY_ID=BENCHFAKEKEY AWS_SECRET_ACCESS_KEY=benchfakesecret AWS_REGION=fr-par \
  s5cmd --endpoint-url "$S3_URL" ls -e "s3://campaign-bench/$SNAP_SEED_PATH/*" 2>/dev/null \
  | awk 'NF >= 4 {print $NF" "$(NF-1)" "$(NF-2)}' | sort > "$LOGD/seed-listing.txt"
SEED_OBJECTS=$(wc -l < "$LOGD/seed-listing.txt")
SEED_BYTES=$(awk '{s += $2} END {printf "%d", s}' "$LOGD/seed-listing.txt")
SEED_SHA=$(sha256sum "$LOGD/seed-listing.txt" | cut -d' ' -f1)
rm -rf "${SEED:?}"
[ "$SEED_OBJECTS" -gt 0 ] && note "liste figée de la graine : $SEED_OBJECTS objets, $SEED_BYTES octets, sha256 $SEED_SHA" || die "liste de la graine vide"

# ---- 4. le vrai user-data, seul l'endpoint change ----------------------------
UD=$W/user-data-e.sh
sed "s#^export S3_ENDPOINT=.*#export S3_ENDPOINT=$S3_URL#" "$BUNDLE_NEW/user-data-e.sh" > "$UD"
d=$(diff "$BUNDLE_NEW/user-data-e.sh" "$UD" | grep -c '^[<>]')
[ "$d" = 2 ] && ok "user-data-e.sh du bundle : une seule ligne réécrite (S3_ENDPOINT)" || fail "user-data réécrit sur $d lignes"
note "user-data-e.sh : sha256 $(sha256sum "$BUNDLE_NEW/user-data-e.sh" | cut -d' ' -f1), $(stat -c %s "$BUNDLE_NEW/user-data-e.sh") octets"

boot() { # boot <racine VM> <journal>
  local root=$1 out=$2
  place_fakes "$root"
  # Place disque (station sous 50 Go) : le corpus complet est posé d'avance en
  # lien dur ; bootstrap ne le télécharge alors pas (même chemin, même octets,
  # empreinte vérifiée par manifest-verify). Le téléchargement par CORPUS_KEY a
  # été répété avec les bundles 18 et 19 (même code). PRELINK_CORPUS=0 le rejoue.
  if [ "${PRELINK_CORPUS:-1}" = 1 ]; then
    mkdir -p "$root/in/corpus"
    ln -f "$(readlink -f "$CORPUS_SRC")" "$root/in/corpus/deces-28M.ndjson.zst" || die "lien dur du corpus impossible"
  fi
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
    SNAP_SOURCE_PATH="$SNAP_SEED_PATH" SNAP_SOURCE_NAME="$SNAP_SEED_NAME" SNAP_SOURCE_OBJECTS="$SEED_OBJECTS" \
    SNAP_SOURCE_BYTES="$SEED_BYTES" SNAP_SOURCE_LISTING_SHA256="$SEED_SHA" LADDER_ES_DOWN="4096 2048" E_REALQ_BUDGET_ES_S=300 E_REALQ_BUDGET_SURCH_S=300 E_OOB_BUDGET_S=120 \
    ES_PORT="$ES_PORT_REH" \
    timeout "$RUN_TIMEOUT_S" bash "$UD" > "$out" 2>&1
}

# Place disque : une fois les images chargées, le corpus complet et les
# archives d'images téléchargés par la VM sont REMPLACÉS par des liens durs vers
# les mêmes octets du bundle (même empreinte : le manifest-verify de fin de
# course reste juste ; ~2,9 Go rendus pendant la course).
purge_vm_inputs() { # purge_vm_inputs <racine VM>
  ( for _ in $(seq 1 720); do
      if [ -e "$1/run/steps/images.done" ]; then
        f= ; src=
        for f in "$1"/in/images/*.tar; do
          src=$BUNDLE_NEW/inputs/images/$(basename "$f"); [ -e "$src" ] || src=$BUNDLE_BASE/inputs/images/$(basename "$f")
          [ -e "$src" ] && cmp -s "$src" "$f" && ln -f "$src" "$f"
        done
        # Ancres : un conteneur ARRÊTÉ par image chargée, pour qu'un nettoyage
        # d'images d'une autre session de la station (prune, rmi) ne les retire
        # pas pendant la course (constaté deux fois le 12/10). Retirées à la fin.
        for img in $(jq -r '.images[] | select(.roles | index("d") != null) | .tag' "$1/in/manifest.json" 2>/dev/null); do
          docker create --name "anchor-e21-$(printf '%s' "$img" | tr -c 'A-Za-z0-9' '-')" "$img" true > /dev/null 2>&1 || true
        done
        f=$1/in/corpus/deces-28M.ndjson.zst
        [ -e "$f" ] && [ "$(stat -c %s "$f")" = "$(stat -L -c %s "$CORPUS_SRC")" ] && ln -f "$(readlink -f "$CORPUS_SRC")" "$f"
        exit 0
      fi
      sleep 5
    done ) &
}
purge_vm_inputs "$VM"

T_START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
t0=$(date -u +%s)
boot "$VM" "$LOGD/boot.out"; rc=$?
note "user-data + run-e : sortie $rc en $(( $(date -u +%s) - t0 )) s (journal $LOGD/boot.out)"
[ "$rc" -eq 0 ] && ok "user-data-e.sh va au bout (bootstrap + run-e.sh)" || fail "user-data-e.sh sort en $rc : $(tail -3 "$LOGD/boot.out" | tr '\n' ' ')"

# ---- 5. bootstrap ----------------------------------------------------------------
for step in layout timer packages s3env toolchain inputs images run; do
  [ -e "$VM/run/steps/$step.done" ] && ok "bootstrap : étape $step" || fail "bootstrap : étape $step sans marque"
done
grep -q "s3 GET /campaign-bench/campaign-v1/toolchain.tar.zst\|GET .*campaign-v1/toolchain.tar.zst" "$LOGD/s3.log" \
  && ok "outillage lu sous la base (TOOLCHAIN_KEY=campaign-v1/…)" || fail "outillage : $(grep -m1 toolchain "$LOGD/s3.log")"
if [ "${PRELINK_CORPUS:-1}" = 1 ]; then
  # Les GET par plages du corpus pendant la course sont ceux de la sonde S3
  # (phase s3-probe) : seul le journal de bootstrap dit s'il l'a téléchargé.
  grep -q 'corpus : s3://' "$VM/out/bootstrap.log" && fail "corpus téléchargé par bootstrap malgré le lien dur" \
    || ok "corpus posé d'avance (lien dur, place disque) : non téléchargé par bootstrap, empreinte vérifiée par manifest-verify"
else
  grep -q 'GET .*campaign-v1/corpus/deces-28M.ndjson.zst' "$LOGD/s3.log" \
    && ok "corpus lu sous la base (CORPUS_KEY=campaign-v1/…)" || fail "corpus : $(grep -m1 corpus "$LOGD/s3.log")"
fi
cmp -s "$VM/in/scripts/run-e.sh" "$BUNDLE_NEW/inputs/scripts/run-e.sh" && cmp -s "$VM/in/scripts/bootstrap.sh" "$BUNDLE_NEW/inputs/scripts/bootstrap.sh" \
  && ok "delta appliqué par-dessus la base (scripts du bundle neuf)" || fail "scripts de la base non remplacés par le delta"
grep -q 'bilan: .* 0 mismatch' "$VM/out/manifest-check.txt" 2>/dev/null \
  && ok "manifest-verify sur l'union base + delta : $(grep 'bilan:' "$VM/out/manifest-check.txt")" || fail "manifest-verify : $(tail -2 "$VM/out/manifest-check.txt" 2>/dev/null)"
jq -e '(.images | length) == 6 and ([.images[] | select(.verdict | startswith("ok") | not)] | length == 0)' "$VM/out/image-identity.json" > /dev/null 2>&1 \
  && ok "identité des 6 images (docker load réel) : $(jq -r '[.images[].verdict] | join(",")' "$VM/out/image-identity.json")" \
  || fail "identité des images : $(jq -c '[.images[] | {tag, verdict}]' "$VM/out/image-identity.json" 2>/dev/null)"
[ -s "$NEWP/results/e/BOOT.json" ] && ok "BOOT.json sous campaign-v1-e/results/e/" || fail "BOOT.json absent de campaign-v1-e/results/e/"
[ ! -e "$BASE/results" ] && ok "rien écrit sous la base campaign-v1" || fail "écriture sous campaign-v1 : $(find "$BASE/results" -type f | head -2)"

# ---- 6. run-e.sh, phase par phase ------------------------------------------------
OUT=$VM/out
for ph in s3-probe surch-restore ingest idle surch-load ref-surch-10240 es-load ref-es-10240 parity restored-parity agg-sonde realq pack; do
  jq -s -e --arg p "$ph" 'any(.[]; .phase == $p)' "$OUT/phases.ndjson" > /dev/null 2>&1 \
    && ok "phase $ph" || fail "phase $ph absente de phases.ndjson"
done
jq -r 'select(.phase != null) | .phase' "$OUT/phases.ndjson" 2>/dev/null | tr '\n' ' ' > "$LOGD/phases.txt"
note "phases : $(cat "$LOGD/phases.txt")"
ordre_e=$(jq -r 'select(.phase != null) | .phase' "$OUT/phases.ndjson" 2>/dev/null | grep -nE '^(realq|ref-es-10240|es-load|surch-load|parity)$' | cut -d: -f2 | tr '\n' ' ')
[ "$ordre_e" = "realq ref-es-10240 es-load surch-load parity " ] \
  && ok "ordre E : requêtes réelles, référence ES, jambe ES, surch, parité" || fail "ordre E : $ordre_e"
jq -e '.planned > 0 and ((.excluded // {}) | to_entries | map(select(.key | test("422"))) | length) > 0' "$OUT/realq-prep.json" > /dev/null 2>&1 \
  && ok "requêtes réelles : $(jq -r '.planned' "$OUT/realq-prep.json") planifiées, 422 de côté $(jq -c '.excluded | with_entries(select(.key | test("422")))' "$OUT/realq-prep.json")" || fail "realq-prep 422 : $(jq -c '{planned, excluded}' "$OUT/realq-prep.json" 2>/dev/null)"
jq -e '.planned == 40' "$OUT/realq-oob-prep.json" > /dev/null 2>&1 && jq -e '.coverage.compared == 40' "$OUT/realq-oob-summary.json" > /dev/null 2>&1 \
  && ok "classe prefix-oob : 40 corps synthétiques rejoués sur ES et surch ($(jq -c '.classes.unweighted | with_entries(select(.value > 0))' "$OUT/realq-oob-summary.json"))" || fail "prefix-oob : $(jq -c '{coverage, classes:.classes.unweighted}' "$OUT/realq-oob-summary.json" 2>/dev/null | head -c 300)"
jq -e '.schema == "campaign-v1/realq-restarts" and (.runs | length) == 4' "$OUT/realq-restarts.json" > /dev/null 2>&1 \
  && ok "redémarrages du rejeu inscrits : $(jq -r '.restarts' "$OUT/realq-restarts.json") (4 rejeux)" || fail "realq-restarts.json : $(jq -c . "$OUT/realq-restarts.json" 2>/dev/null | head -c 300)"
jq -e '([.steps[] | select(.from == "reference")] | length) == 1 and .protocol_id == "e-cache-charged-ref-v1"' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "échelle ES : référence jouée avant la jambe, gardée dans le rapport (protocole e)" || fail "squeeze-es (E) : $(jq -c '{protocol_id, steps:[.steps[] | {cap_mib, from, status}]}' "$OUT/squeeze-es.json" 2>/dev/null | head -c 300)"
jq -e '.status == "ok" and .surch_source == "restore" and .intact_before == true and .unchanged_after == true and .repository.readonly == true' "$OUT/snap-source.json" > /dev/null 2>&1 \
  && ok "snapshot source : liste conforme avant et après, restauration en lecture seule" || fail "snap-source.json : $(jq -c '{status, surch_source, intact_before, unchanged_after}' "$OUT/snap-source.json" 2>/dev/null)"
jq -e '.count == 10000' "$OUT/restore-timing.json" > /dev/null 2>&1 && ok "restauration : _count 10000 en $(jq -r '.total_s' "$OUT/restore-timing.json") s" || fail "restore-timing.json : $(cat "$OUT/restore-timing.json" 2>/dev/null)"
[ ! -e "$OUT/bulk-surch.json" ] && [ -s "$OUT/bulk-es.json" ] && ok "ingestion : ES seul, surch non réingéré" || fail "ingestion : bulk-surch.json présent ou bulk-es.json absent"
boot_ligne=$(grep -n 'PUT .*campaign-v1-e/results/e/BOOT.json' "$LOGD/s3.log" | head -1 | cut -d: -f1)
[ -n "$boot_ligne" ] && tail -n +"$boot_ligne" "$LOGD/s3.log" | grep -q "PUT .*$SNAP_SEED_PATH\|POST .*$SNAP_SEED_PATH\|DELETE .*$SNAP_SEED_PATH" \
  && fail "écriture sous le préfixe du snapshot source après le démarrage" \
  || ok "aucune écriture de la VM sous $SNAP_SEED_PATH (seule la graine y a écrit, avant le démarrage)"
jq -e '(.runs | length) == 4 and all(.runs[]; .status == "ok") and .best_aggregate_mb_s > 0 and .cold_start_reference.restore_wall_s == 99.6' "$OUT/s3-probe.json" > /dev/null 2>&1 \
  && ok "sonde S3 : 4 configurations ($(jq -r '[.runs[] | "\(.streams) flux \(.mb_s) Mo/s"] | join(", ")' "$OUT/s3-probe.json")), référence 99,6 s" || fail "s3-probe.json : $(jq -c '{runs:[.runs[]? | {streams, status}], best_aggregate_mb_s, errors}' "$OUT/s3-probe.json" 2>/dev/null)"
for e in es surch; do
  jq -e '.protocol_id == "e-cache-charged-ref-v1" and (.reference.round_s | type) == "number" and (.direction == "up" or .direction == "down")
         and ([.steps[] | select(.from == "reference")] | length) == 1 and .cache_protocol.steps_drop_simulated >= 1 and .cache_protocol.drop_applied_all == false' "$OUT/squeeze-$e.json" > /dev/null 2>&1 \
    && ok "échelle $e : $(jq -c '{direction, order_tested_mib, floor_mib, lower_bound_mib, stopped_by, ref:.reference.round_s}' "$OUT/squeeze-$e.json")" \
    || fail "échelle $e : $(jq -c '{direction, order_tested_mib, floor_mib, stopped_by, reference, cache_protocol}' "$OUT/squeeze-$e.json" 2>/dev/null | cut -c1-400)"
done
jq -e '.rounds >= 1 and .search.all.count > 0' "$OUT/load-es.json" > /dev/null 2>&1 && ok "es-load : load-es.json" || fail "load-es.json"
jq -e '.rounds >= 1 and .search.all.count > 0' "$OUT/load-surch.json" > /dev/null 2>&1 && ok "surch-load (index restauré) : load-surch.json" || fail "load-surch.json"
jq -e '.restored_index_alias.of == "load-surch.json"' "$OUT/load-surch-restored.json" > /dev/null 2>&1 && ok "C4 sous charge : load-surch-restored.json = jambe surch sur l'index restauré (provenance inscrite)" || fail "load-surch-restored.json"
jq -e '.ok != null' "$OUT/api-restored/compare.json" > /dev/null 2>&1 && ok "parité restaurée : compare.json écrit (ok=$(jq -r '.ok' "$OUT/api-restored/compare.json"), $(jq -r '.failures | length' "$OUT/api-restored/compare.json") écart(s))" || fail "api-restored/compare.json absent"
jq -e '.temoins != null' "$OUT/api-restored/resume.json" > /dev/null 2>&1 || jq -e '[.cases[] | select(.id == "id_get") | .path] | length > 0 and all(.[]; test("ins_0000001") | not)' "$OUT/api-restored/capture.json" > /dev/null 2>&1 \
  && ok "F1 : rejeu restauré avec témoins (id_get hors de ins_0000001)" || fail "F1 : id_get restauré sans témoin"
jq -e '([.cases[] | select(.id == "agg_post_sex_lastname")] | length) == 0
       and ([.cases[] | select(.id == "agg_post_sex_lastname_day" or .id == "agg_get_deathage_lastname" or .id == "agg_get_deathdate_lastname") | .status] | length == 3 and all(.[]; . == 200))' "$OUT/api-full/es-1/capture.json" > /dev/null 2>&1 \
  && ok "F3 : agrégats bornés rejoués (200), sexe × nom non borné hors de la parité" || fail "F3 : catalogue d'agrégats : $(jq -c '[.cases[] | select(.kind == "agg") | {id, status}]' "$OUT/api-full/es-1/capture.json" 2>/dev/null)"
for e in es surch; do
  jq -e '.schema == "campaign-v1/agg-sonde" and .case == "agg_post_sex_lastname" and .status == 200 and .pages >= 1 and (.ms_per_page | type) == "number"' "$OUT/agg-sonde-$e.json" > /dev/null 2>&1 \
    && ok "sonde agrégat non borné $e : $(jq -c '{pages, buckets, ms_per_page, complete, stopped_by}' "$OUT/agg-sonde-$e.json")" || fail "sonde $e : $(cat "$OUT/agg-sonde-$e.json" 2>/dev/null | head -c 300)"
done
jq -e '.applied_to_every_surch_container.SURCH_IDMAP_DISK == "1" and .applied_to_every_surch_container.SURCH_PREFIX_DISK == "1" and .applied_to_every_surch_container.RUST_LOG == "warn,surch_api=info"' "$OUT/surch-env.json" > /dev/null 2>&1 \
  && ok "env surch : IDMAP, PREFIX et RUST_LOG dans chaque conteneur" || fail "surch-env.json : $(jq -c '.applied_to_every_surch_container' "$OUT/surch-env.json" 2>/dev/null)"
jq -e '.status == "ok" and ([.legs[].leg] | index("surch-restored") != null and index("surch-load") != null and index("ref-surch-10240") != null and index("parity-surch") != null)' "$OUT/surch-index-reopen.json" > /dev/null 2>&1 \
  && ok "réouverture : $(jq -r '[.legs[] | "\(.leg)=\(.reopen_lines)"] | join(" ")' "$OUT/surch-index-reopen.json")" || fail "réouverture : $(jq -c '{status, flagged_legs, legs:[.legs[].leg]}' "$OUT/surch-index-reopen.json" 2>/dev/null)"
jq -e '.status == "ok" and .snapshot_refused_after_restore == 0 and (.volume_legs | length) >= 5 and .restored_parity_proxy.non_read == []' "$OUT/surch-readonly.json" > /dev/null 2>&1 \
  && ok "lecture seule : $(jq -r '.volume_legs | length' "$OUT/surch-readonly.json") jambe(s) à volume inchangé, aucun snapshot, proxy en lecture" || fail "lecture seule : $(jq -c '{status, flagged}' "$OUT/surch-readonly.json" 2>/dev/null | cut -c1-300)"
jq -e '.ok == true' "$OUT/corpus-guard.json" > /dev/null 2>&1 && ok "garde des corpus" || fail "corpus-guard.json"
jq -e '.status == "reported" and .coverage.compared > 0' "$OUT/realq-summary.json" > /dev/null 2>&1 \
  && ok "requêtes réelles : $(jq -c '{compared:.coverage.compared, es_run:.coverage.es_run, surch_run:.coverage.surch_run}' "$OUT/realq-summary.json") ; classes $(jq -c '.classes.unweighted | with_entries(select(.value > 0))' "$OUT/realq-summary.json")" \
  || fail "realq-summary.json : $(jq -c '{status, coverage}' "$OUT/realq-summary.json" 2>/dev/null)"
priv=$(jq -r '.archive // empty' "$OUT/realq-private.json" 2>/dev/null)
[ -n "$priv" ] && jq -e '.pushed == true' "$OUT/realq-private.json" > /dev/null 2>&1 && [ -s "$NEWP/results/e/private/$priv" ] \
  && ok "archive privée poussée sous campaign-v1-e/results/e/private/ ($(stat -c %s "$NEWP/results/e/private/$priv") octets), hors de l'archive des preuves" || fail "archive privée : $(cat "$OUT/realq-private.json" 2>/dev/null)"
BENCH_ROOT="$VM" BENCH_IN="$VM/in" BENCH_OUT="$VM/out" BENCH_RUN="$VM/run" bash "$VM/in/scripts/run-e.sh" --check-expected > "$LOGD/check-expected.out" 2>&1 \
  && ok "contrat expected-files-e.txt : complet" || fail "contrat : $(tail -2 "$LOGD/check-expected.out")"

# ---- 7. poussée, emballage, extinction factice -----------------------------------
D=$NEWP/results/e
[ -s "$D/DONE.json" ] && ok "DONE.json poussé sous campaign-v1-e/results/e/ ($(jq -c '{marker, lastPhase, scale, expectCount, missing:.expectedFiles.missing}' "$D/DONE.json"))" \
  || fail "DONE.json absent ($(ls "$D" 2>/dev/null | tr '\n' ' '))"
tarball=$(jq -r '.archive.file // empty' "$D/DONE.json" 2>/dev/null)
[ -n "$tarball" ] && [ -s "$D/$tarball" ] && [ "$(cut -d' ' -f1 < "$D/$tarball.sha256")" = "$(sha256sum "$D/$tarball" | cut -d' ' -f1)" ] \
  && ok "archive $tarball et son .sha256 cohérents" || fail "archive poussée incohérente"
grep -q 'shutdown-refused-no-vm-proof' "$LOGD/boot.out" && ! grep -q 'poweroff' "$LOGD/systemctl.log" 2>/dev/null \
  && ok "extinction refusée sans preuve de VM louée" || fail "refus d'extinction absent (bundle antérieur au garde-fou ?)"
if grep -F '/tmp/' "$VM/out/bootstrap.log" 2>/dev/null | grep -vF "$BENCH_CACHE" | grep -q .; then fail "/tmp mentionné hors racine"; else ok "aucun chemin /tmp hors de la racine du banc"; fi

# ---- 7b. aucune valeur des requêtes réelles hors de l'archive privée -------------
# Chaînes saisies (valeurs `query`/`value` des corps, ≥ 6 caractères, non
# numériques) cherchées dans l'archive des preuves, $OUT et les journaux : seul
# le nombre de chaînes trouvées est affiché.
mkdir -p "$W/public-x"
tar --zstd -xf "$D/$tarball" -C "$W/public-x" 2>/dev/null
fuites=$(CHARGE_PUBLIQUE="$VM/out/run/load-corpus.json" node --input-type=module -e "
  import { readFileSync, readdirSync, statSync } from 'node:fs';
  import { join } from 'node:path';
  import { gunzipSync } from 'node:zlib';
  const lignes = readFileSync(process.argv[1], 'utf8').split('\n').filter(Boolean).slice(0, 400);
  // Les noms du corpus public (tranche 10k) apparaissent légitimement dans les
  // captures de parité et le corpus de charge : seules les chaînes ABSENTES de
  // la tranche publique prouvent une fuite. Les corps entiers aussi.
  // Référence publique : la tranche 10k et le corpus de charge (généré depuis
  // elle avant la phase realq) ; une requête réelle identique à une requête
  // synthétique de ce corpus n'est pas une fuite.
  const publique = gunzipSync(readFileSync(process.argv[2])).toString('latin1') + readFileSync(process.env.CHARGE_PUBLIQUE || '/dev/null').toString('latin1');
  const corps = lignes.map((l) => { try { return JSON.stringify(JSON.parse(l).es); } catch { return null; } }).filter((c) => c && c.length > 40);
  const valeurs = new Set();
  const marche = (n, cle) => {
    if (typeof n === 'string') { if ((cle === 'query' || cle === 'value') && n.length >= 6 && !/^[0-9 ./-]+$/.test(n)) valeurs.add(n); return; }
    if (n && typeof n === 'object') for (const [k, v] of Object.entries(n)) marche(v, k);
  };
  for (const l of lignes) { try { marche(JSON.parse(l).es, null); } catch {} }
  for (const v of [...valeurs]) if (publique.includes(v) || publique.toLowerCase().includes(v.toLowerCase())) valeurs.delete(v);
  for (const c of corps) if (!publique.includes(c)) valeurs.add(c);
  const textes = [];
  const lire = (p) => { for (const e of readdirSync(p)) { const f = join(p, e); const s = statSync(f); if (s.isDirectory()) lire(f); else if (s.size < 200e6) textes.push(readFileSync(f).toString('latin1')); } };
  for (const p of process.argv.slice(3)) { try { statSync(p).isDirectory() ? lire(p) : textes.push(readFileSync(p).toString('latin1')); } catch {} }
  let n = 0; for (const v of valeurs) if (textes.some((t) => t.includes(v))) n += 1;
  console.log(n + ' ' + valeurs.size);
" "$BUNDLE_NEW/inputs/private/realq/es-requests.ndjson" "$BUNDLE_NEW/inputs/surch/tests/matchid_compat/deces/slice-10000-backend.ndjson.gz" "$W/public-x" "$LOGD/boot.out" "$VM/out/bootstrap.log" 2>/dev/null)
rm -rf "${W:?}/public-x"
case "$fuites" in
  "0 "*) ok "aucune des ${fuites#* } chaînes saisies (hors corpus public) ni aucun corps de requête dans l'archive des preuves ni les journaux" ;;
  *) fail "chaînes saisies retrouvées hors de l'archive privée : ${fuites:-contrôle illisible}" ;;
esac

# ---- 8. collect.sh puis verdict.mjs --vms=e --------------------------------------
COL=$W/collected
timeout 300 bash "$B/collect.sh" e --source "local:$NEWP" --once --since "$T_START" --expect-host "$(hostname)" --out "$COL" > "$LOGD/collect.out" 2>&1; rc=$?
[ "$rc" -eq 0 ] && grep -q '^- Marker: DONE$' "$COL/e/destroy-order-e.md" 2>/dev/null \
  && ok "collect.sh d : DONE, empreinte vérifiée, ordre de destruction bench-engine-2026-12-e" || fail "collect.sh d : sortie $rc ($(tail -2 "$LOGD/collect.out" | tr '\n' ' '))"
timeout 600 node "$B/verdict.mjs" --results "$COL" --vms=e --out "$W/verdict" > "$LOGD/verdict.out" 2>&1; rc=$?
note "verdict.mjs --vms=e : sortie $rc"
sed -n '1,12p' "$LOGD/verdict.out"
grep -qE '^verdict.mjs : (GO|NO-GO|INCONCLUSIVE|OPEN)' "$LOGD/verdict.out" && ok "verdict.mjs --vms=e rend une décision lisible" || fail "verdict.mjs : $(head -3 "$LOGD/verdict.out")"
grep -rqs 'simulé' "$W/verdict" "$LOGD/verdict.out" && ok "verdict : plancher refusé sur vidages simulés (attendu en répétition)" || fail "verdict : vidage simulé non relevé"

# ---- 8b. place disque : les gros intrants de la première VM ne servent plus ------
rm -rf "${VM:?}/in/corpus" "${VM:?}/in/images" "${VM:?}/in/toolchain.tar.zst" 2>/dev/null
avail=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
note "disque libre avant le second démarrage : ${avail} Go"
[ "${avail:-0}" -ge "$DISK_MIN_G" ] || { fail "disque libre ${avail} Go < $DISK_MIN_G Go : second démarrage sauté"; SKIP_STALE=1; }

# ---- 9. second démarrage : préfixe peuplé, refus, PARTIAL ------------------------
if [ "$SKIP_STALE" = 0 ]; then
  VM2=$W/vm-stale
  : > "$LOGD/systemctl.log"
  before=$(ls "$D" | wc -l)
  boot "$VM2" "$LOGD/boot-stale.out"; rc=$?
  reason=$(cat "$VM2/run/stop-reason" 2>/dev/null || true)
  case "$rc:$reason" in
    0:*) fail "second démarrage accepté sur campaign-v1-e/results/e/ peuplé" ;;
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
if [ "$RC" -eq 0 ]; then printf 'PASS run-e.rehearsal.sh (%s)\n' "$W"; else printf 'FAIL run-e.rehearsal.sh — voir %s\n' "$W"; fi
exit "$RC"
