#!/usr/bin/env bash
# bundle.sh — construit le bundle de campagne v1 (images, scripts, outillage,
# corpus) et son manifeste d'empreintes.
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B2), §1 et §4.
#
#   ./bundle.sh                        bundle complet dans
#                                      $BENCH_CACHE/campaign-v1/bundle/
#   ./bundle.sh --skip-images          sans docker save (répétition locale)
#   ./bundle.sh --skip-toolchain       sans téléchargement node/tsx
#   ./bundle.sh --no-upload            ne pousse rien (pas de bucket)
#   ./bundle.sh --with-refs            ajoute packages/engine-bench/refs/
#                                      (référentiels locaux, hors git)
#   ./bundle.sh --surch-env f.json     env SURCH_* validé par l'équipe surch (B12)
#   ./bundle.sh --require=a            n'exige que les images de la VM A
#                                      (défaut a,b : le backend est exigé)
#   ./bundle.sh --reuse=<bundle>       reprend d'un bundle publié (copie, pas
#                                      le bundle courant) les archives d'images,
#                                      toolchain.tar.zst et l'identité des
#                                      images, octet pour octet : ni docker save
#                                      ni npm. Pas de poussée : la liste des
#                                      objets nouveaux ou changés est écrite
#                                      dans upload-delta.txt (bundle 17).
#   ./bundle.sh --user-data=b          ne régénère que ce user-data ; l'autre
#                                      est repris tel quel de --reuse
#   ./bundle.sh --reuse=<bundle> --new-surch --require=c --user-data=c
#                                      VM C (run-c-readme.md) : ES, backend,
#                                      images auxiliaires et outillage repris
#                                      octet pour octet ; SEULE l'image surch
#                                      change : tirée par digest
#                                      (SURCH_IMAGE_REF=…@sha256:…), sauvée et
#                                      identifiée dans son archive ; rôles des
#                                      images étendus à c (alpine:3 : a, b, c)
#   S3_PREFIX=campaign-v1-d ./bundle.sh --reuse=<bundle> --new-surch --require=d --user-data=d \
#        --realq=<échantillon.ndjson> --base-prefix=campaign-v1 …
#                                      VM D (run-d-readme.md) : comme C, plus
#                                      l'échantillon de requêtes réelles
#                                      (inputs/private/realq/, mode 600, jamais
#                                      scanné ni imprimé), images étendues à d
#   ./bundle.sh --reuse=<base-bundle> --new-surch --base-prefix=campaign-v1 \
#        --require=h --user-data=h --no-upload
#                                      Run H uses G_BODIES_FILE and H_EXTRA_BODIES_FILE.
#                                      --h-draft allows missing H inputs for local review.
#   S3_PREFIX=campaign-v1-c ./bundle.sh --reuse=<bundle> --base-prefix=campaign-v1 …
#                                      run C (préfixe NEUF) : seuls les objets
#                                      nouveaux ou changés (upload-delta.txt)
#                                      vont sous S3_PREFIX ; les objets repris
#                                      restent sous le préfixe de base, que le
#                                      user-data désigne (S3_BASE_PREFIX,
#                                      TOOLCHAIN_KEY, CORPUS_KEY) : la VM lit la
#                                      base puis le delta par-dessus, et
#                                      manifest-verify juge chaque empreinte
#
# Revue globale appliquée ici : R3 (identité des images lue dans l'archive,
# `--platform linux/amd64`, image exigée absente = sortie 1), R4 (l'outillage
# part dans le bucket à `$S3_PREFIX/toolchain.tar.zst`, plus dans le user-data),
# R6 (scan de secrets par valeurs puis par noms, `ACCESS_KEY_ID` inclus),
# R19 (commit de l'image et commit du harnais séparés, `*.py` exclu).
#
# Le bundle est la seule source de vérité des images et des scripts de la
# campagne : une autre session a déjà fait un `docker prune` sur la workstation
# (§2), donc les tarballs comptent plus que le cache docker local.
#
# Règles tenues : Node 22 et Bash seulement, aucune dépendance npm ajoutée au
# dépôt (tsx est installé DANS le bundle, hors dépôt), aucun `.env` lu ni
# recopié, `~/src/surch` lu en lecture seule via `git archive`, rien écrit dans
# /tmp (tout le provisoire va dans $BENCH_CACHE).
#
# Arborescence produite :
#   bundle/manifest.json          empreintes, images (avec digests d'archive),
#                                 commits image et harnais, corpus, env
#   bundle/toolchain.tar.zst      outillage téléchargé par la VM (curl sigv4)
#   bundle/inputs/manifest-verify.mjs
#   bundle/inputs/image-digests.mjs   identité lue dans une archive docker save
#   bundle/inputs/scripts/        scripts engine-bench + campagne (à plat)
#   bundle/inputs/fixtures/       tranche, mapping et rejeu de référence
#   bundle/inputs/surch/          sous-ensemble surch au commit du harnais, sans *.py
#   bundle/inputs/matchid/        packages/deces-backend/src (buildRequest.ts)
#   bundle/inputs/oracle/         b1_oracle (L0)
#   bundle/inputs/images/*.tar    docker save --platform linux/amd64
#   bundle/inputs/toolchain/      node 22, tsx empaqueté, s5cmd + wrappers
# Le corpus (2,09 Go) n'est pas copié dans le bundle : il est poussé tel quel
# depuis son emplacement d'origine, et vérifié par son empreinte.
set -euo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
MATCHID_SRC=$(cd -- "$B/../../.." && pwd)
SURCH_SRC=${SURCH_SRC:-$HOME/src/surch}

# Commit de l'IMAGE surch (§1, §0 : candidat gelé) — le tag local garde
# `sha-<court>` : `vm-surch-ci.sh:50` en dérive le chemin S3 du snapshot.
# Addendum `addendum-image-25eca75.md`, DERNIÈRE section (2026-12-07, « NEW
# CANDIDATE ») : e6d4355b (main 4a578ce) remplace 25eca75 et ff64f63 partout.
# L'image est gelée à la création de la VM A, et jusqu'à la fin de la campagne.
SURCH_IMAGE_COMMIT=${SURCH_IMAGE_COMMIT:-4a578ce48d089e908959acb196cd06e659dc34cd}
# Commit du HARNAIS surch (revue R19, addendum) : d209516 passe
# SURCH_POSTINGS_DISK=1 et SURCH_SOURCE_COMPRESS=1 au conteneur restauré.
SURCH_HARNESS_COMMIT=${SURCH_HARNESS_COMMIT:-d209516bf63a5aee64b46b669856eecbe0767596}
SURCH_IMAGE_REF=${SURCH_IMAGE_REF:-ghcr.io/rhanka/surch@sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad}
SURCH_DIGEST=${SURCH_DIGEST:-sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad}
ES_IMAGE_REF=docker.elastic.co/elasticsearch/elasticsearch:8.6.1@sha256:159534b0af912835c708face6c4620029adbbd0d27c8cccd34968d2dba8d74b8
ES_DIGEST=sha256:159534b0af912835c708face6c4620029adbbd0d27c8cccd34968d2dba8d74b8
BACKEND_IMAGE=${BENCH_BACKEND_IMAGE:-matchid/deces-backend:engine-bench-ref10k}
DATAPREP_BACKEND_IMAGE=${M_DATAPREP_BACKEND_IMAGE:-matchid/matchid-backend:0.4.0-300ef7}
# Étiquettes locales des images tirées par digest : `docker load` restitue une
# référence utilisable par les runners, et le manifeste garde le digest d'origine.
ES_TAG=campaign-v1/es:8.6.1
SURCH_TAG=${SURCH_TAG:-campaign-v1/surch:sha-4a578ce}
AUX_IMAGES="redis:7.2-alpine curlimages/curl:8.10.1 alpine:3"
# Rôles qui exigent chaque image (revue R3) : VM A n'a pas besoin de l'image du
# backend, VM B si. Une image manquante pour un rôle demandé fait sortir en 1.
REQUIRE=${REQUIRE:-a,b}
NODE_VERSION=${NODE_VERSION:-22.22.1}
TSX_SPEC=${TSX_SPEC:-tsx@4}
CORPUS=${CORPUS:-$HOME/surch-bench-data/deces-28M.ndjson.zst}
CORPUS_DOCS=${CORPUS_DOCS:-28917511}
S3_PREFIX_GIVEN=${S3_PREFIX:-}
S3_PREFIX=${S3_PREFIX:-campaign-v1}
# run C : préfixe où vivent déjà les objets repris (bundle 17, `campaign-v1`).
# Vide = un seul préfixe (tout est sous S3_PREFIX, comme les bundles 16 et 17).
S3_BASE_PREFIX=${S3_BASE_PREFIX:-}
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
S3_REGION=${S3_REGION:-fr-par}
BENCH_ZONE=${BENCH_ZONE:-fr-par-1}
# Les quatre référentiels que deces-backend charge depuis /refs (même liste que
# le préflight de run-b.sh et `ensure_refs` de stack.sh).
REFS_FILES="wikidata.json communes.json disposable-mail.txt userDB.json"
# Source des référentiels (hors git) ; surchargeable par la recette.
REFS_SRC=${REFS_SRC:-$MATCHID_SRC/packages/engine-bench/refs}
SCAN_TARGETS=()

SKIP_IMAGES=0
SKIP_TOOLCHAIN=0
SKIP_CORPUS=0
UPLOAD=1
WITH_REFS=0
SURCH_ENV_FILE=
REUSE_DIR=
USER_DATA_ROLES=a,b
NEW_SURCH=0
# Durée de la VM C (couche 3, depuis le début du boot) : run-c-readme.md.
RUN_MAX_C=${RUN_MAX_C:-18900}
# VM D (run-d-readme.md) : même budget que C.
RUN_MAX_D=${RUN_MAX_D:-18900}
# VM E (run-e-readme.md) : 8 h.
RUN_MAX_E=${RUN_MAX_E:-28800}
# VM G : restauration/ingestion, quatre budgets de mesure et emballage.
RUN_MAX_G=${RUN_MAX_G:-21600}
G_IMAGE_COMMIT=47f387d2cd4bc8c8e2bbadfdee017770afd315b9
G_BODIES_FILE=${G_BODIES_FILE:-}
BUILD_G=0
BUILD_H=0
BUILD_I=0
BUILD_J=0
H_DRAFT=0
H_MISSING=()
H_SURCH_PRESENT=1
H_EXTRA_BODIES_FILE=${H_EXTRA_BODIES_FILE:-}
RUN_MAX_H=${RUN_MAX_H:-12000}
RUN_MAX_I=${RUN_MAX_I:-9000}
RUN_MAX_J=${RUN_MAX_J:-9600}
RUN_MAX_M=${RUN_MAX_M:-2400}
RUN_MAX_BUILD_M=${RUN_MAX_BUILD_M:-4800}
# Run M fleet explicit budget plan (seconds; derived from REDESIGN.md §2 and AMEND2.md).
M_SERVE_BOOT_MARGIN_S=${M_SERVE_BOOT_MARGIN_S:-300}
M_G1_BOOT_MARGIN_S=${M_G1_BOOT_MARGIN_S:-300}
M_SERVE_PACK_RESERVE_S=${M_SERVE_PACK_RESERVE_S:-300}
M_SERVE_RESTORE_S=${M_SERVE_RESTORE_S:-150}
M_G1_RESTORE_S=${M_G1_RESTORE_S:-390}
M_WARMUP_S=${M_WARMUP_S:-60}
M_S1_S=${M_S1_S:-300}
M_S2_S=${M_S2_S:-600}
M_R1B_S=${M_R1B_S:-630}
M_ABBA_S=${M_ABBA_S:-300}
M_SYNC_WAIT_MAX_S=${M_SYNC_WAIT_MAX_S:-300}
M_SERVE_MARGIN_S=${M_SERVE_MARGIN_S:-300}
M_BUILD_BOOT_MARGIN_S=${M_BUILD_BOOT_MARGIN_S:-600}
M_BUILD_INGEST_SNAP_S=${M_BUILD_INGEST_SNAP_S:-1500}
M_BUILD_DP_POST_ALLOWANCE_S=${M_BUILD_DP_POST_ALLOWANCE_S:-300}
M_BUILD_PACK_RESERVE_S=${M_BUILD_PACK_RESERVE_S:-600}
M_BUILD_MARGIN_S=${M_BUILD_MARGIN_S:-300}
# Runs K, L and M reuse the Run J harness with their own image, prefix and collector.
RUN_J_VARIANT=${RUN_J_VARIANT:-j}
M_BUILDERS_ONLY=${M_BUILDERS_ONLY:-0}
M_BUILD_SLOTS=${M_BUILD_SLOTS-m-build-es,m-build-cand,m-build-base}
M_DATAPREP_TIMEOUT_S_W1=${M_DATAPREP_TIMEOUT_S_W1:-}
M_DATAPREP_TIMEOUT_S_W8=${M_DATAPREP_TIMEOUT_S_W8:-}
M_DATAPREP_TIMEOUT_S_W30=${M_DATAPREP_TIMEOUT_S_W30:-}
M_CAND_DIGEST=${M_CAND_DIGEST:-}
M_CAND_COMMIT=${M_CAND_COMMIT:-}
M_CAND_REPO=${M_CAND_REPO:-ghcr.io/rhanka/surch}
M_CAND_CUSTOM=0
M_CAND_LABEL=${M_CAND_LABEL:-}
M_BASE_DIGEST=${M_BASE_DIGEST:-}
M_BASE_COMMIT=${M_BASE_COMMIT:-}
M_BASE_CONFIG=${M_BASE_CONFIG:-}
M_BASE_REPO=${M_BASE_REPO:-ghcr.io/rhanka/surch}
M_BASE_CUSTOM=0
M_BASE_LABEL=${M_BASE_LABEL:-}
M_EXPECTED_DOCS=${M_EXPECTED_DOCS:-}
# Essai RECHERCHES (RUN_J_VARIANT=r, une VM PRO2-L < 1 h 30) : image surch
# paramétrée par l'environnement, jamais épinglée ici — elle désigne l'image
# publiée du commit fusionné de la PR surch #118 (head de PR 134fd801 au
# 28/12, SHA/digest de merge inconnus tant que #118 n'est pas fusionnée).
# Sans ces variables, la variante r refuse de générer (fail-closed).
RECHERCHES_SURCH_COMMIT=${RECHERCHES_SURCH_COMMIT:-}
RECHERCHES_SURCH_DIGEST=${RECHERCHES_SURCH_DIGEST:-}
RECHERCHES_SURCH_CONFIG=${RECHERCHES_SURCH_CONFIG:-auto}
RECHERCHES_SURCH_REPO=${RECHERCHES_SURCH_REPO:-ghcr.io/rhanka/surch}
RECHERCHES_EXPECT_COUNT=${RECHERCHES_EXPECT_COUNT:-28917511}
RECHERCHES_G_ES_ENVELOPES=${RECHERCHES_G_ES_ENVELOPES:-P1:2.5:8g:4g}
RECHERCHES_G_SURCH_ENVELOPES=${RECHERCHES_G_SURCH_ENVELOPES:-P1:2.5:8g}
RECHERCHES_G_IDLE_S=${RECHERCHES_G_IDLE_S:-10}
RECHERCHES_INGEST_TIMEOUT_S=${RECHERCHES_INGEST_TIMEOUT_S:-2700}
RECHERCHES_PARITY_BUDGET_S=${RECHERCHES_PARITY_BUDGET_S:-600}
REPLAY_PACK_KEY=${REPLAY_PACK_KEY:-replay/pack.sealed}
REPLAY_PACK_SHA256=${REPLAY_PACK_SHA256:-}
REPLAY_WORKLOADS=${REPLAY_WORKLOADS:-warmup,S1,S2}
M_SURCH_CONFIG=${M_SURCH_CONFIG:-}
# VM D : échantillon de requêtes réelles (données personnelles : préfixe privé du
# bucket seulement, jamais dans le dépôt).
REALQ_FILE=

for arg in "$@"; do
  case "$arg" in
    --skip-images) SKIP_IMAGES=1 ;;
    --skip-toolchain) SKIP_TOOLCHAIN=1 ;;
    --skip-corpus) SKIP_CORPUS=1 ;;
    --no-upload) UPLOAD=0 ;;
    --h-draft) H_DRAFT=1 ;;
    --with-refs) WITH_REFS=1 ;;
    --surch-env=*) SURCH_ENV_FILE=${arg#*=} ;;
    --require=*) REQUIRE=${arg#*=} ;;
    --reuse=*) REUSE_DIR=${arg#*=} ;;
    --user-data=*) USER_DATA_ROLES=${arg#*=} ;;
    --new-surch) NEW_SURCH=1 ;;
    --base-prefix=*) S3_BASE_PREFIX=${arg#*=} ;;
    --realq=*) REALQ_FILE=${arg#*=} ;;
    -h|--help) awk 'NR > 1 && !/^#/ {exit} NR > 1 {print}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'usage : %s --help\n' "$0" >&2; exit 2 ;;
  esac
done

log() { printf '[bundle %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }
sha() { sha256sum "$1" | cut -d' ' -f1; }

[[ "$BENCH_ZONE" =~ ^fr-par-[123]$ ]] || die "invalid BENCH_ZONE: $BENCH_ZONE"

m_fleet_workload_seconds() {
  local wl_csv=$1 total=0 w
  IFS=',' read -ra _wls <<< "$wl_csv"
  for w in "${_wls[@]}"; do
    case "$w" in
      warmup) total=$(( total + ${M_WARMUP_S:-60} )) ;;
      S1) total=$(( total + ${M_S1_S:-300} )) ;;
      S2) total=$(( total + ${M_S2_S:-600} )) ;;
      R1b) total=$(( total + ${M_R1B_S:-630} )) ;;
      G5_abba) total=$(( total + ${M_ABBA_S:-300} )) ;;
      "") ;;
      *) die "Run M fleet: unknown workload '$w' in '$wl_csv'" ;;
    esac
  done
  printf '%s\n' "$total"
}

m_build_slot_timeout_s() {
  local slot=${1:-} default_s=${2:-2520} v=
  case "$slot" in
    m-build-w1) v=${M_DATAPREP_TIMEOUT_S_W1:-${M_DATAPREP_TIMEOUT_S:-2700}} ;;
    m-build-w8) v=${M_DATAPREP_TIMEOUT_S_W8:-${M_DATAPREP_TIMEOUT_S:-2700}} ;;
    m-build-w30) v=${M_DATAPREP_TIMEOUT_S_W30:-${M_DATAPREP_TIMEOUT_S:-2700}} ;;
    *) v=${M_DATAPREP_TIMEOUT_S:-$default_s} ;;
  esac
  printf '%s\n' "$v"
}

m_build_slot_dataprep_config() {
  # Output: es_threads|recipe_threads|recipe_queue|slot_label|timeout_s
  # Monthly formula: RECIPE_THREADS = ES_THREADS + 2, RECIPE_QUEUE = ES_THREADS + 4.
  local slot=${1:-}
  case "$slot" in
    m-build-w1)  printf '1|3|5|M3 1w|%s\n' "$(m_build_slot_timeout_s m-build-w1 2700)" ;;
    m-build-w8)  printf '8|10|12|M3 8w|%s\n' "$(m_build_slot_timeout_s m-build-w8 2700)" ;;
    m-build-w30) printf '30|32|34|M3 30w|%s\n' "$(m_build_slot_timeout_s m-build-w30 2700)" ;;
    *) printf '%s|%s|%s||%s\n' \
         "${M_DATAPREP_ES_THREADS:-30}" "${M_DATAPREP_RECIPE_THREADS:-32}" \
         "${M_DATAPREP_RECIPE_QUEUE:-34}" "${M_DATAPREP_TIMEOUT_S:-}" ;;
  esac
}

m_needs_baseline_image() {
  if [ "${M_BUILDERS_ONLY:-0}" = 1 ] && ! m_build_slot_enabled m-build-base \
     && ! m_build_slot_enabled m-build-cand && ! m_build_slot_enabled m-build-es; then
    return 1
  fi
  return 0
}

m_build_slot_configs_json() {
  local s es_t rec_t rec_q lbl to_s
  local ndjson=$BENCH_CACHE/campaign-v1/m-build-slot-configs.jsonl
  mkdir -p "$BENCH_CACHE/campaign-v1"
  : > "$ndjson"
  for s in ${M_BUILD_SLOTS_LIST:-}; do
    IFS='|' read -r es_t rec_t rec_q lbl to_s < <(m_build_slot_dataprep_config "$s")
    jq -nc --arg slot "$s" --arg es_t "$es_t" --arg rec_t "$rec_t" --arg rec_q "$rec_q" \
      --arg lbl "$lbl" --arg to_s "$to_s" \
      '{key:$slot, value:{
          esThreads:(if $es_t == "" then null else ($es_t | tonumber) end),
          recipeThreads:(if $rec_t == "" then null else ($rec_t | tonumber) end),
          recipeQueue:(if $rec_q == "" then null else ($rec_q | tonumber) end),
          label:(if $lbl == "" then null else $lbl end),
          timeoutS:(if $to_s == "" then null else ($to_s | tonumber) end)
        }}' >> "$ndjson"
  done
  jq -sc 'from_entries' "$ndjson"
  rm -f "$ndjson"
}

m_fleet_slot_budget() {
  local role_mode=$1 workloads=$2 sync_barrier=$3 run_max_s=$4 slot=${5:-}
  local boot_margin_s pack_reserve_s restore_s barrier_s workload_s margin_s
  local usable_s required_replay_s required_total_s surplus_s
  case "$role_mode" in
    build)
      boot_margin_s=${M_BUILD_BOOT_MARGIN_S:-600}
      pack_reserve_s=${M_BUILD_PACK_RESERVE_S:-600}
      restore_s=0
      barrier_s=0
      workload_s=${M_BUILD_INGEST_SNAP_S:-1500}
      if [ "${M_BUILD_METHOD:-dataprep}" = dataprep ]; then
        local dp_timeout_s
        dp_timeout_s=$(m_build_slot_timeout_s "$slot" 2520)
        local dp_post_s=${M_BUILD_DP_POST_ALLOWANCE_S:-300}
        [[ "$dp_timeout_s" =~ ^[0-9]+$ ]] || die "Run M fleet budget: M_DATAPREP_TIMEOUT_S for slot '${slot:-default}' must be a non-negative integer (got '$dp_timeout_s')"
        [[ "$dp_post_s" =~ ^[0-9]+$ ]] || die "Run M fleet budget: M_BUILD_DP_POST_ALLOWANCE_S must be a non-negative integer (got '$dp_post_s')"
        local dp_required_s=$(( dp_timeout_s + dp_post_s ))
        if [ "$dp_required_s" -gt "$workload_s" ]; then
          workload_s=$dp_required_s
        fi
      fi
      margin_s=${M_BUILD_MARGIN_S:-300}
      ;;
    g1)
      boot_margin_s=${M_G1_BOOT_MARGIN_S:-${M_SERVE_BOOT_MARGIN_S:-300}}
      pack_reserve_s=${M_SERVE_PACK_RESERVE_S:-300}
      restore_s=${M_G1_RESTORE_S:-390}
      barrier_s=0
      workload_s=$(m_fleet_workload_seconds "$workloads")
      margin_s=${M_SERVE_MARGIN_S:-300}
      ;;
    serve)
      boot_margin_s=${M_SERVE_BOOT_MARGIN_S:-300}
      pack_reserve_s=${M_SERVE_PACK_RESERVE_S:-300}
      restore_s=${M_SERVE_RESTORE_S:-150}
      if [ "$sync_barrier" = 1 ]; then barrier_s=${M_SYNC_WAIT_MAX_S:-300}; else barrier_s=0; fi
      workload_s=$(m_fleet_workload_seconds "$workloads")
      margin_s=${M_SERVE_MARGIN_S:-300}
      ;;
    *) die "Run M fleet: unknown role_mode '$role_mode'" ;;
  esac
  for _v in "$boot_margin_s" "$pack_reserve_s" "$restore_s" "$barrier_s" "$workload_s" "$margin_s" "$run_max_s"; do
    [[ "$_v" =~ ^[0-9]+$ ]] || die "Run M fleet budget values must be non-negative integers (got '$_v')"
  done
  usable_s=$(( run_max_s - boot_margin_s - pack_reserve_s ))
  required_replay_s=$(( restore_s + barrier_s + workload_s + margin_s ))
  required_total_s=$(( boot_margin_s + required_replay_s + pack_reserve_s ))
  surplus_s=$(( run_max_s - required_total_s ))
  printf '%s|%s|%s|%s|%s|%s|%s|%s|%s|%s\n' \
    "$boot_margin_s" "$pack_reserve_s" "$restore_s" "$barrier_s" "$workload_s" "$margin_s" \
    "$usable_s" "$required_replay_s" "$required_total_s" "$surplus_s"
}

m_validate_build_slots() {
  local raw=${M_BUILD_SLOTS-m-build-es,m-build-cand,m-build-base}
  local s seen=, count=0
  local -a parsed=()
  for s in ${raw//,/ }; do
    case "$s" in
      m-build-es|m-build-cand|m-build-base|m-build-w1|m-build-w8|m-build-w30) ;;
      *) die "Run M fleet: invalid builder slot '$s' in M_BUILD_SLOTS='$raw' (allowed: m-build-es,m-build-cand,m-build-base,m-build-w1,m-build-w8,m-build-w30)" ;;
    esac
    case "$seen" in
      *",$s,"*) die "Run M fleet: duplicate builder slot '$s' in M_BUILD_SLOTS='$raw'" ;;
    esac
    seen="$seen$s,"
    parsed+=("$s")
    count=$(( count + 1 ))
  done
  [ "$count" -gt 0 ] || die "Run M fleet: M_BUILD_SLOTS must select at least one builder slot"
  M_BUILD_SLOTS_LIST="${parsed[*]}"
  M_BUILD_SLOTS_JSON=$(printf '%s\n' "${parsed[@]}" | jq -Rsc 'split("\n") | map(select(length > 0))')
}

m_build_slot_enabled() {
  local slot=$1
  case " ${M_BUILD_SLOTS_LIST:-m-build-es m-build-cand m-build-base} " in
    *" $slot "*) return 0 ;;
    *) return 1 ;;
  esac
}

m_fleet_slot_specs() {
  # Format: slot|stage|flavor|disk_gb|role_mode|engine|snap_subdir|needs_corpus|engine_filter|source|sync_barrier|workloads|run_max
  local cand_short=${SURCH_IMAGE_COMMIT:-}
  local base_short=${SURCH_BASELINE_COMMIT:-}
  [[ "$cand_short" =~ ^[0-9a-f]{7,40}$ ]] \
    || die "Run M fleet: SURCH_IMAGE_COMMIT must be a 7-40 hex commit (got '${cand_short:-<empty>}')"
  [[ "$base_short" =~ ^[0-9a-f]{7,40}$ ]] \
    || die "Run M fleet: SURCH_BASELINE_COMMIT must be a 7-40 hex commit (got '${base_short:-<empty>}')"
  cand_short=${cand_short:0:7}
  base_short=${base_short:0:7}
  m_validate_build_slots
  if m_build_slot_enabled m-build-es; then
    printf 'm-build-es|0|PRO2-L|150|build|es|m-es|1|es|ingest|0||%s\n' "$RUN_MAX_BUILD_M"
  fi
  if m_build_slot_enabled m-build-cand; then
    printf 'm-build-cand|0|PRO2-L|150|build|surch-candidate|m-surch-%s|1|surch-candidate|ingest|0||%s\n' "$cand_short" "$RUN_MAX_BUILD_M"
  fi
  if m_build_slot_enabled m-build-base; then
    printf 'm-build-base|0|PRO2-L|150|build|surch-baseline|m-surch-%s|1|surch-baseline|ingest|0||%s\n' "$base_short" "$RUN_MAX_BUILD_M"
  fi
  # w1/w8/w30 : `engine` (surch-w<N>) nomme la variante d'écriture, mais
  # `engine_filter` choisit l'IMAGE, et les trois slots chargent la même image
  # candidate. Un filtre `surch-w30` n'est pas un mot-clé d'`image_filter_jq`
  # (bootstrap.sh) : il tombait dans le cas général `$t == $f`, égalité stricte
  # avec l'étiquette `campaign-v1/surch:sha-…`, donc zéro image et arrêt W1-11
  # (run mm3, 2026-12-22).
  if m_build_slot_enabled m-build-w1; then
    printf 'm-build-w1|0|PRO2-L|150|build|surch-w1|m-surch-%s-w1|1|surch-candidate|ingest|0||%s\n' "$cand_short" "$RUN_MAX_BUILD_M"
  fi
  if m_build_slot_enabled m-build-w8; then
    printf 'm-build-w8|0|PRO2-L|150|build|surch-w8|m-surch-%s-w8|1|surch-candidate|ingest|0||%s\n' "$cand_short" "$RUN_MAX_BUILD_M"
  fi
  if m_build_slot_enabled m-build-w30; then
    printf 'm-build-w30|0|PRO2-L|150|build|surch-w30|m-surch-%s-w30|1|surch-candidate|ingest|0||%s\n' "$cand_short" "$RUN_MAX_BUILD_M"
  fi
  if [ "${M_BUILDERS_ONLY:-0}" != 1 ]; then
    cat <<EOF
m-es|1|BASIC3-X4C-16G|100|serve|es|m-es|0|es|snapshot|1|warmup,S1,S2|$RUN_MAX_M
m-cand-a|1|BASIC3-X4C-16G|100|serve|surch-candidate|m-surch-$cand_short|0|surch-candidate|snapshot|1|warmup,S1,S2|$RUN_MAX_M
m-cand-b|1|BASIC3-X4C-16G|100|serve|surch-candidate|m-surch-$cand_short|0|surch-candidate|snapshot|1|warmup,S1,S2|$RUN_MAX_M
m-base|1|BASIC3-X4C-16G|100|serve|surch-baseline|m-surch-$base_short|0|surch-baseline|snapshot|1|warmup,S1,S2|$RUN_MAX_M
m-g1|1|BASIC3-X4C-16G|100|g1|all||0|all|snapshot|0|R1b,G5_abba|$RUN_MAX_M
EOF
  fi
}

m_fleet_budget_check() {
  local slot stage flavor disk_gb role_mode engine snap_subdir needs_corpus engine_filter source sync_barrier workloads run_max
  local boot_margin_s pack_reserve_s restore_s barrier_s workload_s margin_s usable_s required_replay_s required_total_s surplus_s
  while IFS='|' read -r slot stage flavor disk_gb role_mode engine snap_subdir needs_corpus engine_filter source sync_barrier workloads run_max; do
    [ -n "$slot" ] || continue
    IFS='|' read -r boot_margin_s pack_reserve_s restore_s barrier_s workload_s margin_s usable_s required_replay_s required_total_s surplus_s \
      < <(m_fleet_slot_budget "$role_mode" "$workloads" "$sync_barrier" "$run_max" "$slot")
    if [ "$usable_s" -lt "$required_replay_s" ] || [ "$surplus_s" -lt 0 ]; then
      die "Run M fleet budget insufficient for $slot ($role_mode): RUN_MAX=${run_max}s < required=${required_total_s}s (boot=${boot_margin_s}s + restore=${restore_s}s + barrier=${barrier_s}s + workloads=${workload_s}s + margin=${margin_s}s + pack_reserve=${pack_reserve_s}s; usable=${usable_s}s < required_replay=${required_replay_s}s)"
    fi
  done < <(m_fleet_slot_specs)
}

# run-c : rôles a, b, c (liste non vide, sans doublon ni inconnu).
roles_valides() {
  local liste=$1 r vus=,
  [ -n "$liste" ] || return 1
  for r in ${liste//,/ }; do
    case "$r" in a|b|c|d|e|g|h|i|j) ;; *) return 1 ;; esac
    case "$vus" in *",$r,"*) return 1 ;; esac
    vus="$vus$r,"
  done
  return 0
}
roles_valides "$USER_DATA_ROLES" || die "--user-data=$USER_DATA_ROLES : liste de a, b, c, d, e, g, h, i, j attendue"
roles_valides "$REQUIRE" || die "--require=$REQUIRE : liste de a, b, c, d, e, g, h, i, j attendue"
case ",$REQUIRE,$USER_DATA_ROLES," in
  *,j,*)
    [ "$REQUIRE,$USER_DATA_ROLES,$NEW_SURCH,$UPLOAD,$SKIP_CORPUS" = j,j,1,0,0 ] && [ "$S3_BASE_PREFIX" = campaign-v1 ] \
      || die "Run J requires --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload and the corpus"
    case "$RUN_J_VARIANT" in j|k|l|m|r) ;; *) die "RUN_J_VARIANT must be j, k, l, m or r (got $RUN_J_VARIANT)" ;; esac
    BUILD_J=1
    if [ "$RUN_J_VARIANT" = k ]; then
      [ "${S3_PREFIX_GIVEN:-campaign-v1-k}" = campaign-v1-k ] || die "Unexpected Run K prefix"
      S3_PREFIX=campaign-v1-k
      SURCH_IMAGE_COMMIT=77f802709d89fd545f2337d7ede675fd15b5c50c
      SURCH_DIGEST=sha256:5466dfc4937ca1c113dd6fecc8e27de2075f07456a441805808cd6e73746c5bf
      H_SURCH_CONFIG=sha256:7d4c08a0f13aa5febf00e29d73f75c15e65e217d0c2d7f875ed34f2dba5b6d35
    elif [ "$RUN_J_VARIANT" = l ]; then
      [ "${S3_PREFIX_GIVEN:-campaign-v1-l}" = campaign-v1-l ] || die "Unexpected Run L prefix"
      S3_PREFIX=campaign-v1-l
      SURCH_IMAGE_COMMIT=6f21b856f8303b0fe43ea3657022e32629977cb7
      SURCH_DIGEST=sha256:b5aacb78363de4e66c949b3e6f1591d7b91b16e9751134f16f3f5715b5bb14d9
      H_SURCH_CONFIG=sha256:5c3b6dd37e3cba187fd2c6a72d45213244dea1e9176655d0fc3228ece1bd11de
    elif [ "$RUN_J_VARIANT" = m ]; then
      case "${S3_PREFIX_GIVEN:-campaign-v1-m}" in
        campaign-v1-m)
          [[ "$M_SURCH_CONFIG" =~ ^sha256:[0-9a-f]{64}$ ]] \
            || die "Run M requires M_SURCH_CONFIG as sha256:<64 hex> (linux/amd64 image config for surch 30c85e8)"
          S3_PREFIX=campaign-v1-m
          SURCH_IMAGE_COMMIT=30c85e8fe99483f1e5d67a8ea28703b84826fecf
          SURCH_DIGEST=sha256:17a166264571d839468fa0dd78e08ee2895d79ca57049185bc3f448c411dd63f
          H_SURCH_CONFIG=$M_SURCH_CONFIG
          SURCH_BASELINE_COMMIT=6f21b856f8303b0fe43ea3657022e32629977cb7
          SURCH_BASELINE_DIGEST=sha256:b5aacb78363de4e66c949b3e6f1591d7b91b16e9751134f16f3f5715b5bb14d9
          SURCH_BASELINE_CONFIG=sha256:5c3b6dd37e3cba187fd2c6a72d45213244dea1e9176655d0fc3228ece1bd11de
          ;;
        campaign-v1-mi|campaign-v1-mi-*|campaign-v1-mlb|campaign-v1-mlb-*|campaign-v1-mlc|campaign-v1-mlc-*|campaign-v1-mm3|campaign-v1-mm3-*)
          mi_prefix=${S3_PREFIX_GIVEN:-campaign-v1-mi}
          [[ "$mi_prefix" =~ ^campaign-v1-m(i|lb|lc|m3)(-[a-z0-9][a-z0-9-]*)?$ ]] \
            || die "Unexpected Run M indexing prefix: $mi_prefix"
          if [ -n "$M_EXPECTED_DOCS" ]; then
            [[ "$M_EXPECTED_DOCS" =~ ^[1-9][0-9]*$ ]] \
              || die "M_EXPECTED_DOCS must be a positive integer (got '$M_EXPECTED_DOCS')"
          fi
          if [ -n "$M_CAND_LABEL" ]; then
            [[ "$M_CAND_LABEL" =~ ^[A-Za-z0-9._\ +-]{1,40}$ ]] \
              || die "M_CAND_LABEL must match ^[A-Za-z0-9._ +-]{1,40}$ (got '$M_CAND_LABEL')"
          fi
          if [ -n "$M_BASE_LABEL" ]; then
            [[ "$M_BASE_LABEL" =~ ^[A-Za-z0-9._\ +-]{1,40}$ ]] \
              || die "M_BASE_LABEL must match ^[A-Za-z0-9._ +-]{1,40}$ (got '$M_BASE_LABEL')"
          fi
          S3_PREFIX=$mi_prefix
          M_BUILDERS_ONLY=1
          # One-variable candidate switch: pass M_CAND_DIGEST + M_CAND_COMMIT (OCI revision)
          # (and optionally M_SURCH_CONFIG) without editing bundle.sh.
          if [ -n "$M_CAND_DIGEST" ] || [ -n "$M_CAND_COMMIT" ]; then
            [[ "$M_CAND_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] \
              || die "Run M indexing: M_CAND_DIGEST must be sha256:<64 hex> (got '${M_CAND_DIGEST:-<empty>}')"
            [[ "$M_CAND_COMMIT" =~ ^[0-9a-f]{40}$ ]] \
              || die "Run M indexing: M_CAND_COMMIT must be a 40-hex OCI revision commit (got '${M_CAND_COMMIT:-<empty>}')"
            M_CAND_CUSTOM=1
            SURCH_IMAGE_COMMIT=$M_CAND_COMMIT
            SURCH_DIGEST=$M_CAND_DIGEST
            if [ -n "$M_SURCH_CONFIG" ]; then
              [[ "$M_SURCH_CONFIG" =~ ^sha256:[0-9a-f]{64}$ ]] \
                || die "Run M indexing: M_SURCH_CONFIG must be sha256:<64 hex> (got '$M_SURCH_CONFIG')"
              H_SURCH_CONFIG=$M_SURCH_CONFIG
            else
              # Resolved from the verified linux/amd64 archive config digest after docker save of the @sha256: ref.
              H_SURCH_CONFIG=auto
            fi
          else
            # Default indexing bundle (escompat): candidate = 30c85e8 + ES root, baseline = 6f21b85 + ES root.
            SURCH_IMAGE_COMMIT=afbd850364084b422722292f4aa943c5c1d249df
            SURCH_DIGEST=sha256:8e877cc5ef8c5c54e58d77b33ac62a5fa97831d7898281f662d0f5c6f0ea77f4
            H_SURCH_CONFIG=${M_SURCH_CONFIG:-sha256:1325d4e8852d4cec3daf8607b6c8df9fc8943739a2059ed4e0435608b9c88a13}
            [[ "$H_SURCH_CONFIG" =~ ^sha256:[0-9a-f]{64}$ ]] \
              || die "Run M indexing requires valid sha256 H_SURCH_CONFIG"
          fi
          # One-variable baseline switch (mirrors M_CAND_*): pass M_BASE_DIGEST + M_BASE_COMMIT
          # (and optionally M_BASE_CONFIG) without editing bundle.sh. Default stays 3dbf467 escompat.
          if [ -n "$M_BASE_DIGEST" ] || [ -n "$M_BASE_COMMIT" ]; then
            [[ "$M_BASE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] \
              || die "Run M indexing: M_BASE_DIGEST must be sha256:<64 hex> (got '${M_BASE_DIGEST:-<empty>}')"
            [[ "$M_BASE_COMMIT" =~ ^[0-9a-f]{40}$ ]] \
              || die "Run M indexing: M_BASE_COMMIT must be a 40-hex OCI revision commit (got '${M_BASE_COMMIT:-<empty>}')"
            M_BASE_CUSTOM=1
            SURCH_BASELINE_COMMIT=$M_BASE_COMMIT
            SURCH_BASELINE_DIGEST=$M_BASE_DIGEST
            if [ -n "$M_BASE_CONFIG" ]; then
              [[ "$M_BASE_CONFIG" =~ ^sha256:[0-9a-f]{64}$ ]] \
                || die "Run M indexing: M_BASE_CONFIG must be sha256:<64 hex> (got '$M_BASE_CONFIG')"
              SURCH_BASELINE_CONFIG=$M_BASE_CONFIG
            else
              SURCH_BASELINE_CONFIG=auto
            fi
          else
            SURCH_BASELINE_COMMIT=3dbf467b6cbde9339c3201a989d9e36026acdce8
            SURCH_BASELINE_DIGEST=sha256:360bb1acfc4a458b62990bf222c2b2f9a54599abf41de913fd1613c6dbd5fdb1
            SURCH_BASELINE_CONFIG=sha256:ac19496e315d064b4d5a39fab895c1829479a7f54624a1aab241007b52b45b33
          fi
          ;;
        *) die "Unexpected Run M prefix" ;;
      esac
      if [ "$M_BASE_CUSTOM" = 1 ]; then
        SURCH_BASELINE_REF="${M_BASE_REPO}@${SURCH_BASELINE_DIGEST}"
      else
        SURCH_BASELINE_REF=ghcr.io/rhanka/surch:sha-$SURCH_BASELINE_COMMIT@$SURCH_BASELINE_DIGEST
      fi
      SURCH_BASELINE_TAG=campaign-v1/surch:sha-${SURCH_BASELINE_COMMIT:0:7}
    elif [ "$RUN_J_VARIANT" = r ]; then
      # Essai RECHERCHES : préfixe neuf campaign-v1-r[-suffixe], image surch
      # de l'environnement (voir RECHERCHES_SURCH_* ci-dessus). Aucun défaut
      # silencieux : sans commit/digest prouvés de l'image fusionnée #118,
      # la génération du bundle r s'arrête ici.
      r_prefix=${S3_PREFIX_GIVEN:-campaign-v1-r}
      [[ "$r_prefix" =~ ^campaign-v1-r(-[a-z0-9][a-z0-9-]*)?$ ]] \
        || die "Unexpected Recherches prefix: $r_prefix"
      S3_PREFIX=$r_prefix
      [[ "$RECHERCHES_SURCH_COMMIT" =~ ^[0-9a-f]{40}$ ]] \
        || die "Run Recherches (r) requires RECHERCHES_SURCH_COMMIT as the 40-hex merged surch commit of PR #118 (got '${RECHERCHES_SURCH_COMMIT:-<empty>}')"
      [[ "$RECHERCHES_SURCH_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] \
        || die "Run Recherches (r) requires RECHERCHES_SURCH_DIGEST as sha256:<64 hex> of the published surch image (got '${RECHERCHES_SURCH_DIGEST:-<empty>}')"
      [[ "$RECHERCHES_SURCH_CONFIG" =~ ^(auto|sha256:[0-9a-f]{64})$ ]] \
        || die "Run Recherches (r) requires RECHERCHES_SURCH_CONFIG as auto or sha256:<64 hex> (got '$RECHERCHES_SURCH_CONFIG')"
      [[ "$RECHERCHES_EXPECT_COUNT" =~ ^[1-9][0-9]*$ ]] \
        || die "RECHERCHES_EXPECT_COUNT must be a positive integer (got '$RECHERCHES_EXPECT_COUNT')"
      [[ "$RUN_MAX_J" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$RUN_MAX_J" -le 5400 ] \
        || die "Run Recherches (r) timer exceeds 5400 seconds (external cap 1h30; RUN_MAX_J default is 9600, set RUN_MAX_J=5100)"
      SURCH_IMAGE_COMMIT=$RECHERCHES_SURCH_COMMIT
      SURCH_DIGEST=$RECHERCHES_SURCH_DIGEST
      H_SURCH_CONFIG=$RECHERCHES_SURCH_CONFIG
    else
      [ "${S3_PREFIX_GIVEN:-campaign-v1-j}" = campaign-v1-j ] || die "Unexpected Run J prefix"
      S3_PREFIX=campaign-v1-j
      SURCH_IMAGE_COMMIT=89f893ac80480e250ccfff5be4c553e35f5efb30
      SURCH_DIGEST=sha256:8b6074ae542d435e54529d771ad1ca2d5ca3c756eff2804af2cad672a236885c
      H_SURCH_CONFIG=sha256:8f35eed2da7402874619cae941757c6598d0fa5a8e5dd0d010f5fbdcc85b250f
    fi
    if [ "$M_CAND_CUSTOM" = 1 ]; then
      SURCH_IMAGE_REF="${M_CAND_REPO}@${SURCH_DIGEST}"
    elif [ "$RUN_J_VARIANT" = r ]; then
      SURCH_IMAGE_REF="${RECHERCHES_SURCH_REPO}:sha-$SURCH_IMAGE_COMMIT@${SURCH_DIGEST}"
    else
      SURCH_IMAGE_REF=ghcr.io/rhanka/surch:sha-$SURCH_IMAGE_COMMIT@$SURCH_DIGEST
    fi
    SURCH_TAG=campaign-v1/surch:sha-${SURCH_IMAGE_COMMIT:0:7}
    if [ "$RUN_J_VARIANT" = m ]; then
      [[ "$RUN_MAX_M" =~ ^[1-9][0-9]{0,5}$ ]] && [ "$RUN_MAX_M" -le 43200 ] || die "Run M timer exceeds 43200 seconds"
      [[ "$RUN_MAX_BUILD_M" =~ ^[1-9][0-9]{0,5}$ ]] && [ "$RUN_MAX_BUILD_M" -le 43200 ] || die "Run M build timer exceeds 43200 seconds"
      m_validate_build_slots
      m_fleet_budget_check
    else
      [ "$(stat -c %a -- "$G_BODIES_FILE" 2>/dev/null)" = 600 ] || die "Run J requires the Run G bodies in a mode-600 file"
      node "$B/h-legs.mjs" check-g "$G_BODIES_FILE" || die "Invalid Run G bodies"
      [ -n "$H_EXTRA_BODIES_FILE" ] || die "Run J requires H_EXTRA_BODIES_FILE"
      node "$B/h-legs.mjs" check "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" >/dev/null || die "Invalid Run J sample"
      [[ "$RUN_MAX_J" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$RUN_MAX_J" -le 9600 ] || die "Run J timer exceeds 9600 seconds"
      if [ "$RUN_J_VARIANT" = r ]; then
        [ "$RUN_MAX_J" -le 5400 ] || die "Run Recherches (r) timer exceeds 5400 seconds (external cap 1h30)"
      fi
    fi
    ;;
  *,i,*)
    [ "$REQUIRE,$USER_DATA_ROLES,$NEW_SURCH,$UPLOAD,$SKIP_CORPUS" = i,i,1,0,0 ] && [ "$S3_BASE_PREFIX" = campaign-v1 ] \
      || die "Run I requires --require=i --user-data=i --new-surch --base-prefix=campaign-v1 --no-upload and the corpus"
    [ "${S3_PREFIX_GIVEN:-campaign-v1-i}" = campaign-v1-i ] || die "Unexpected Run I prefix"
    BUILD_I=1
    S3_PREFIX=campaign-v1-i
    SURCH_IMAGE_COMMIT=5e240cea7974b9f1903f6f3d74a51ed7824ca9cd
    SURCH_DIGEST=sha256:82aad8ac7aaf93b635ca2aeaa3d1c2201acfc9bfe908a494c42688beeef53936
    H_SURCH_CONFIG=sha256:f847138d9ce0349e1471b9c14ebfbaf30382eac7dae67948c2bf92a01677183a
    SURCH_IMAGE_REF=ghcr.io/rhanka/surch:sha-$SURCH_IMAGE_COMMIT@$SURCH_DIGEST
    SURCH_TAG=campaign-v1/surch:sha-${SURCH_IMAGE_COMMIT:0:7}
    [ "$(stat -c %a -- "$G_BODIES_FILE" 2>/dev/null)" = 600 ] || die "Run I requires the Run G bodies in a mode-600 file"
    node "$B/h-legs.mjs" check-g "$G_BODIES_FILE" || die "Invalid Run G bodies"
    [ -n "$H_EXTRA_BODIES_FILE" ] || die "Run I requires H_EXTRA_BODIES_FILE"
    node "$B/h-legs.mjs" check "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" >/dev/null || die "Invalid Run I sample"
    [[ "$RUN_MAX_I" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$RUN_MAX_I" -le 9000 ] || die "Run I timer exceeds 9000 seconds"
    ;;
  *,h,*)
    [ "$REQUIRE,$USER_DATA_ROLES,$NEW_SURCH,$UPLOAD,$SKIP_CORPUS" = h,h,1,0,0 ] && [ "$S3_BASE_PREFIX" = campaign-v1 ] \
      || die "Run H requires --require=h --user-data=h --new-surch --base-prefix=campaign-v1 --no-upload and the corpus"
    [ "${S3_PREFIX_GIVEN:-campaign-v1-h}" = campaign-v1-h ] || die "Unexpected Run H prefix"
    BUILD_H=1
    S3_PREFIX=campaign-v1-h
    SURCH_IMAGE_COMMIT=f4451bde08bf7a19874e55498ef0dfb75de0bcad
    SURCH_DIGEST=sha256:c39f7dce1d053ae865fea05007c78d1d97a6bbbf9caef8c0dfdda5dc99ab446a
    # linux/amd64 config of this digest, resolved during the pinned pull and
    # checked against the reviewed archive. This also authenticates an offline
    # Docker load, which drops RepoDigests from legacy exports.
    H_SURCH_CONFIG=sha256:ef85956070bd3f277476d56141a6999cadc0501b8c0a1faf6da29e170ad06a8f
    SURCH_IMAGE_REF=ghcr.io/rhanka/surch:sha-$SURCH_IMAGE_COMMIT@$SURCH_DIGEST
    SURCH_TAG=campaign-v1/surch:sha-${SURCH_IMAGE_COMMIT:0:7}
    [ "$(stat -c %a -- "$G_BODIES_FILE" 2>/dev/null)" = 600 ] || die "Run H requires the Run G bodies in a mode-600 file"
    node "$B/h-legs.mjs" check-g "$G_BODIES_FILE" || die "Invalid Run G bodies"
    if [ -n "$H_EXTRA_BODIES_FILE" ]; then
      node "$B/h-legs.mjs" check "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" >/dev/null || die "Invalid Run H sample"
    else
      [ "$H_DRAFT" = 1 ] || die "Run H requires H_EXTRA_BODIES_FILE"
      H_MISSING+=(private_parity_and_fuzzy_sample)
    fi
    [[ "$RUN_MAX_H" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$RUN_MAX_H" -le 12000 ] || die "Run H timer exceeds 12000 seconds"
    ;;
  *,g,*)
    BUILD_G=1
    S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-g}
    [ -s "$G_BODIES_FILE" ] || die "G_BODIES_FILE absent ou vide (VM G)"
    node "$B/g-cpu.mjs" check "$G_BODIES_FILE" || die "G_BODIES_FILE invalide"
    [[ "$RUN_MAX_G" =~ ^[1-9][0-9]*$ ]] || die "RUN_MAX_G doit être un entier positif"
    ;;
esac
[ "$H_DRAFT" = 0 ] || [ "$BUILD_H" = 1 ] || die "--h-draft is only for Run H"
if [ -n "$REALQ_FILE" ]; then
  [ -s "$REALQ_FILE" ] || die "--realq=$REALQ_FILE : échantillon absent ou vide"
fi
if [ "$NEW_SURCH" = 1 ] && [ -z "$REUSE_DIR" ]; then die "--new-surch exige --reuse=<bundle> (seule l'image surch change)"; fi
# run C : un préfixe de base n'a de sens qu'avec --reuse (les objets repris y
# sont déjà) et que s'il diffère du préfixe de la VM. Les clés S3 tolèrent peu
# de caractères : on n'en accepte pas d'autres.
if [ -n "$S3_BASE_PREFIX" ]; then
  [ -n "$REUSE_DIR" ] || die "--base-prefix exige --reuse=<bundle> (les objets repris vivent sous le préfixe de base)"
  [ "$S3_BASE_PREFIX" != "$S3_PREFIX" ] || die "--base-prefix=$S3_BASE_PREFIX = S3_PREFIX : un seul préfixe, ne pas passer --base-prefix"
  [[ "$S3_BASE_PREFIX" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] && [[ "$S3_PREFIX" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] \
    || die "préfixes S3 illisibles (S3_PREFIX=$S3_PREFIX, --base-prefix=$S3_BASE_PREFIX) : lettres, chiffres, . _ - et / seulement"
fi

# ---- cache et arborescence -------------------------------------------------
if [ -z "${BENCH_CACHE:-}" ]; then
  command -v node >/dev/null || die "node est nécessaire pour résoudre BENCH_CACHE"
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache)
fi
mkdir -p "$BENCH_CACHE" && chmod 700 "$BENCH_CACHE"
BUNDLE_FINAL=${BUNDLE:-$BENCH_CACHE/campaign-v1/bundle}
# W1-12 : on construit dans `bundle.new/` et on renomme à la fin. La version
# revue faisait `rm -rf "$BUNDLE"` AVANT de regarder si les images étaient là :
# sur une station dont le magasin docker a été purgé, le seul exemplaire des
# images (les tarballs de la passe précédente) était détruit avant l'échec.
BUNDLE=$BUNDLE_FINAL.new
STAGE=$BENCH_CACHE/campaign-v1/stage
ENTRIES=$BENCH_CACHE/campaign-v1/entries.jsonl
log "bundle   $BUNDLE_FINAL (construction dans $BUNDLE)"
log "cache    $BENCH_CACHE"

for tool in git tar jq sha256sum docker; do
  command -v "$tool" >/dev/null || die "commande manquante : $tool"
done

if [ "$BUILD_G" = 1 ]; then
  # Le tag ne sert qu'à résoudre le digest OCI. Le tirage, le contrôle de
  # révision et l'archive partent ensuite de la référence épinglée.
  G_IMAGE=ghcr.io/rhanka/surch:sha-$G_IMAGE_COMMIT
  SURCH_DIGEST=$(docker buildx imagetools inspect --format '{{json .Manifest}}' "$G_IMAGE" | jq -er '.digest') \
    || die "résolution du digest OCI impossible pour $G_IMAGE"
  [[ "$SURCH_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "digest OCI illisible pour $G_IMAGE"
  SURCH_IMAGE_REF=ghcr.io/rhanka/surch@$SURCH_DIGEST
  SURCH_IMAGE_COMMIT=$G_IMAGE_COMMIT
  SURCH_TAG=campaign-v1/surch:sha-${G_IMAGE_COMMIT:0:7}
  if ! docker image inspect --format '{{.Id}}' "$SURCH_IMAGE_REF" >/dev/null 2>&1; then
    docker pull --platform linux/amd64 "$SURCH_IMAGE_REF" >&2 || die "tirage de $SURCH_IMAGE_REF impossible"
  fi
fi

# ---- 0. --reuse : bundle 17 (VM B arrêtée au préflight, référentiels absents) --
# Le bundle 16 était complet sauf `refs/`. Le reconstruire en entier refaisait
# `docker save` (le magasin local ne porte plus les étiquettes de campagne) et
# `npm install tsx@4` : d'autres octets, d'autres empreintes, donc 830 Mo
# d'images et l'outillage à repousser, et une image dont l'archive n'est plus
# celle de la VM A. `--reuse` reprend ces pièces telles quelles, après
# vérification de leurs empreintes contre le manifeste repris, et refuse si
# celui-ci ne désigne pas exactement les mêmes images.
if [ -n "$REUSE_DIR" ]; then
  [ -d "$REUSE_DIR" ] || die "--reuse : dossier introuvable : $REUSE_DIR"
  REUSE_DIR=$(cd -- "$REUSE_DIR" && pwd)
  [ -s "$REUSE_DIR/manifest.json" ] || die "--reuse : manifeste absent de $REUSE_DIR"
  [ "$REUSE_DIR" != "$(cd -- "$(dirname -- "$BUNDLE_FINAL")" 2>/dev/null && pwd)/$(basename -- "$BUNDLE_FINAL")" ] \
    || die "--reuse ne peut pas désigner le bundle publié lui-même ($BUNDLE_FINAL), remplacé en fin de construction : en faire d'abord une copie (cp -al)"
  [ "$SKIP_IMAGES" = "0" ] && [ "$SKIP_TOOLCHAIN" = "0" ] \
    || die "--reuse exclut --skip-images et --skip-toolchain (les pièces reprises sont celles de la VM)"
  if [ "$NEW_SURCH" = 1 ]; then
    # run-c : ES, backend et outillage identiques ; l'image surch DOIT changer
    # (sinon --reuse simple), et son étiquette aussi (deux images, un nom = la VM
    # mesurerait l'une sous le nom de l'autre).
    jq -e --arg sd "$SURCH_DIGEST" --arg st "$SURCH_TAG" --arg ei "$ES_IMAGE_REF" --arg bi "$BACKEND_IMAGE" '
        .surch.pinnedDigest != $sd and .surch.tag != $st and .es.image == $ei and .backend.image == $bi
        and (.payload.sha256 // "") != "" and ((.images // []) | length) > 0' \
        "$REUSE_DIR/manifest.json" >/dev/null \
      || die "--reuse --new-surch : ES ou backend différents, outillage absent, ou image/étiquette surch inchangées (SURCH_DIGEST, SURCH_TAG) : réutilisation refusée"
    # Le digest annoncé n'est pas cru : l'image doit être présente SOUS sa
    # référence épinglée (docker pull par digest vérifie le contenu), pas
    # seulement sous une étiquette locale.
    [[ "$SURCH_IMAGE_REF" == *@"$SURCH_DIGEST" ]] \
      || die "--new-surch : SURCH_IMAGE_REF ($SURCH_IMAGE_REF) ne se termine pas par @SURCH_DIGEST ($SURCH_DIGEST)"
    SURCH_LOCAL_SOURCE=$SURCH_IMAGE_REF
    if ! docker image inspect --format '{{.Id}}' "$SURCH_LOCAL_SOURCE" >/dev/null 2>&1; then
      if { [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ]; } && [ "$(docker image inspect --format '{{.Id}}' "$SURCH_TAG" 2>/dev/null || true)" = "$H_SURCH_CONFIG" ]; then
        SURCH_LOCAL_SOURCE=$H_SURCH_CONFIG
        log "Run ${BUILD_J:+J}${BUILD_I:+I}${BUILD_H:+H} uses the local image with the pinned linux/amd64 config"
      else
        SURCH_LOCAL_SOURCE=
      fi
    fi
    if [ -z "$SURCH_LOCAL_SOURCE" ]; then
      if [ "$BUILD_H" = 1 ] && [ "$H_DRAFT" = 1 ]; then
        H_SURCH_PRESENT=0
        H_MISSING+=(pinned_surch_image)
      else
        die "--new-surch : image absente sous sa référence épinglée — \`docker pull $SURCH_IMAGE_REF\` d'abord (le digest est vérifié par le registre, jamais cru sur parole)"
      fi
    fi
  else
  jq -e --arg si "$SURCH_IMAGE_REF" --arg sd "$SURCH_DIGEST" --arg st "$SURCH_TAG" \
        --arg sc "$SURCH_IMAGE_COMMIT" --arg ei "$ES_IMAGE_REF" --arg bi "$BACKEND_IMAGE" '
      .surch.image == $si and .surch.pinnedDigest == $sd and .surch.tag == $st
      and .surch.imageCommit == $sc and .es.image == $ei and .backend.image == $bi
      and (.payload.sha256 // "") != "" and ((.images // []) | length) > 0' \
      "$REUSE_DIR/manifest.json" >/dev/null \
    || die "--reuse : le manifeste de $REUSE_DIR ne désigne pas les mêmes images (surch, ES, backend) ou n'a ni images ni outillage : réutilisation refusée"
  fi
  REUSE_MANIFEST_SHA=$(sha "$REUSE_DIR/manifest.json")
  log "réutilisation : $REUSE_DIR (manifeste $REUSE_MANIFEST_SHA)"
fi

# ---- 1. répertoires --------------------------------------------------------
roles_intersect() {
  # roles_intersect "a,b" "b" → 0 si un rôle commun
  local a=$1 b=$2 r
  for r in ${b//,/ }; do
    case ",$a," in *",$r,"*) return 0 ;; esac
  done
  return 1
}

CORE_IMAGE_ROLES=a,b,c
BACKEND_IMAGE_ROLES=b,c
if [ "$BUILD_G" = 1 ]; then
  CORE_IMAGE_ROLES+=,g
  BACKEND_IMAGE_ROLES+=,g
fi

image_source() {
  # image_source <référence par digest> <étiquette de campagne>
  # Affiche la référence réellement inspectable, ou échoue.
  # W1-12 (complément) : `docker save` d'une étiquette ne conserve AUCUN
  # RepoDigest dans l'archive (`RepoDigests: null`, vérifié sur les tarballs de
  # la passe 1). La marche à suivre « charger les tarballs de la passe
  # précédente » ne satisfait donc pas un `inspect <ref>@sha256:…` : sans ce
  # repli sur l'étiquette, le précontrôle refusait de reconstruire un bundle
  # réparable alors que l'image était bien présente. Le digest épinglé reste
  # inscrit dans le manifeste, et c'est l'identité lue DANS l'archive qui fait
  # foi (`image_identity` côté VM compare les digests d'archive, pas les
  # RepoDigests).
  local ref=$1 tag=$2
  if docker image inspect --format '{{.Id}}' "$ref" >/dev/null 2>&1; then printf '%s\n' "$ref"; return 0; fi
  if docker image inspect --format '{{.Id}}' "$tag" >/dev/null 2>&1; then printf '%s\n' "$tag"; return 0; fi
  return 1
}

precheck_images() {
  # W1-12 : refuser AVANT tout `rm`, avec la marche à suivre. Les huit
  # références de la campagne peuvent être absentes du magasin docker local
  # (purge d'une autre session) ; les tarballs de la passe précédente sont
  # alors la seule source, et il ne faut pas les détruire.
  [ "$SKIP_IMAGES" = "1" ] && { log "précontrôle des images : sauté (--skip-images)"; return 0; }
  [ -n "$REUSE_DIR" ] && { log "précontrôle des images : sauté (--reuse : archives reprises de $REUSE_DIR)"; return 0; }
  local -a refs=()
  local ref rest tag roles missing=''
  refs+=("$SURCH_IMAGE_REF|$SURCH_TAG|$CORE_IMAGE_ROLES")
  refs+=("$ES_IMAGE_REF|$ES_TAG|$CORE_IMAGE_ROLES")
  local aux
  for aux in $AUX_IMAGES; do
    refs+=("$aux|$aux|$CORE_IMAGE_ROLES")
  done
  refs+=("$BACKEND_IMAGE|$BACKEND_IMAGE|$BACKEND_IMAGE_ROLES")
  for ref in "${refs[@]}"; do
    local image=${ref%%|*} r
    rest=${ref#*|}; tag=${rest%%|*}; r=${rest##*|}
    roles_intersect "$r" "$REQUIRE" || continue
    image_source "$image" "$tag" >/dev/null 2>&1 || missing="$missing $image($r)"
  done
  if [ -n "$missing" ]; then
    # exec-rehearsal (R21) : backticks échappés. Non échappés, la marche à
    # suivre EXÉCUTAIT `docker pull` (substitution de commande) en composant
    # le message d'erreur : un tirage réseau non demandé, sorties mêlées au message.
    die "images exigées par --require=$REQUIRE absentes du magasin docker ET rien n'a été supprimé :$missing
  marche à suivre : charger les tarballs de la passe précédente
  (\`for t in ${BUNDLE_FINAL:-<bundle>}/inputs/images/*.tar; do docker load -i \"\$t\"; done\`)
  ou re-tirer par digest (\`docker pull $SURCH_IMAGE_REF\`, ES et images auxiliaires idem)."
  fi
  log "précontrôle des images : toutes présentes pour --require=$REQUIRE"
}

check_surch_revision() {
  # fix3 : le digest épinglé et le commit inscrit au manifeste doivent désigner
  # la MÊME image. L'étiquette OCI `org.opencontainers.image.revision` de
  # l'image présente localement le dit ; un écart arrête tout AVANT le moindre
  # `rm` (une campagne mesurant une image sous le nom d'une autre est perdue).
  # Image absente (--skip-images sur une station purgée) : rien à comparer, dit.
  local src rev
  [ "$H_SURCH_PRESENT" = 1 ] || return 0
  if [ "$NEW_SURCH" = 1 ] || [ "$BUILD_G" = 1 ]; then
    # run C : la référence ÉPINGLÉE seule (tirée par digest, vérifiée plus haut),
    # jamais le repli sur l'étiquette locale : une image seulement étiquetée n'a
    # rien prouvé.
    src=${SURCH_LOCAL_SOURCE:-$SURCH_IMAGE_REF}
  else
    src=$(image_source "$SURCH_IMAGE_REF" "$SURCH_TAG" 2>/dev/null) || { log "révision surch : image absente localement, contrôle non fait"; SURCH_REVISION_LABEL=; return 0; }
  fi
  rev=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$src" 2>/dev/null || true)
  [ "$rev" = "<no value>" ] && rev=
  SURCH_REVISION_LABEL=$rev
  if [ -z "$rev" ]; then
    # run C : une image NOUVELLE sans étiquette de révision ne se rattache à
    # aucun commit ; le manifeste ne peut pas dire ce qui est mesuré. Refus.
    if [ "$NEW_SURCH" = 1 ] || [ "$BUILD_G" = 1 ]; then
      die "étiquette OCI org.opencontainers.image.revision absente de $src — impossible de prouver que le digest est le commit $SURCH_IMAGE_COMMIT : refusé"
    fi
    log "révision surch : étiquette OCI absente de $src (contrôle non concluant)"
    return 0
  fi
  [ "$rev" = "$SURCH_IMAGE_COMMIT" ] \
    || die "image surch $src : révision OCI $rev ≠ SURCH_IMAGE_COMMIT $SURCH_IMAGE_COMMIT (digest et commit ne désignent pas la même image)"
  log "révision surch : $rev = SURCH_IMAGE_COMMIT ($src)"
  if [ "$BUILD_J" = 1 ] && [ "${RUN_J_VARIANT:-j}" = m ] && [ -n "${SURCH_BASELINE_REF:-}" ] && m_needs_baseline_image; then
    local bsrc brev
    bsrc=$(image_source "$SURCH_BASELINE_REF" "$SURCH_BASELINE_TAG" 2>/dev/null || true)
    if [ -n "$bsrc" ]; then
      brev=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$bsrc" 2>/dev/null || true)
      [ "$brev" = "<no value>" ] && brev=
      SURCH_BASELINE_REVISION_LABEL=$brev
      if [ -z "$brev" ]; then
        case "$S3_PREFIX" in
          campaign-v1-mi|campaign-v1-mi-*|campaign-v1-mlb|campaign-v1-mlb-*|campaign-v1-mlc|campaign-v1-mlc-*|campaign-v1-mm3|campaign-v1-mm3-*)
            die "étiquette OCI org.opencontainers.image.revision absente de la baseline $bsrc ($SURCH_BASELINE_COMMIT)"
            ;;
        esac
        log "révision surch baseline : étiquette OCI absente de $bsrc"
      else
        [ "$brev" = "$SURCH_BASELINE_COMMIT" ] \
          || die "image surch baseline $bsrc : révision OCI $brev ≠ SURCH_BASELINE_COMMIT $SURCH_BASELINE_COMMIT"
        log "révision surch baseline : $brev = SURCH_BASELINE_COMMIT ($bsrc)"
      fi
    fi
  fi
}
SURCH_REVISION_LABEL=
SURCH_BASELINE_REVISION_LABEL=
check_surch_revision

prepare() {
  # Repartir de zéro côté construction seulement : `$BUNDLE_FINAL` n'est
  # remplacé qu'à la fin (W1-12).
  rm -rf "$BUNDLE" "$STAGE"
  mkdir -p "$BUNDLE/inputs"/{scripts,fixtures,surch,matchid,oracle,images,toolchain} "$STAGE" "$BUNDLE/inputs/compose"
  chmod 700 "$BUNDLE" "$STAGE"
  : > "$ENTRIES"
}
precheck_images
prepare

record() {
  # record <chemin absolu> : inscrit l'entrée (chemin relatif à inputs/)
  local abs=$1 rel
  rel=${abs#"$BUNDLE/inputs/"}
  [ "$rel" != "$abs" ] || die "record hors de inputs/ : $abs"
  jq -nc --arg path "$rel" --argjson bytes "$(stat -c %s "$abs")" --arg sha256 "$(sha "$abs")" \
    '{path:$path, bytes:$bytes, sha256:$sha256}' >> "$ENTRIES"
}
record_tree() {
  # record_tree <dossier> : inscrit tous les fichiers du dossier, triés
  local dir=$1 f
  find "$dir" -type f -print0 | sort -z | while IFS= read -r -d '' f; do record "$f"; done
}

# ---- 2. scripts engine-bench + campagne ------------------------------------
# Les scripts de campagne ne sont pas encore commités (aucun commit dans cette
# voie) : `git archive HEAD` les ignorerait. On copie donc l'arbre de travail
# et le manifeste note la provenance exacte (`source`).
collect_scripts() {
  log "scripts : engine-bench + campagne (arbre de travail)"
  local src=$MATCHID_SRC/packages/engine-bench f
  for f in "$src"/*.mjs "$src"/*.sh; do
    [ -f "$f" ] || continue
    # exec-rehearsal (L2) : les *.sh d'engine-bench (stack.sh) partaient en 644 ;
    # run-b.sh les lance désormais par bash, et le bit suit les scripts de
    # campagne (755) pour un appel direct à la main sur la VM.
    case "$f" in
      *.sh) install -m 755 "$f" "$BUNDLE/inputs/scripts/$(basename "$f")" ;;
      *) install -m 644 "$f" "$BUNDLE/inputs/scripts/$(basename "$f")" ;;
    esac
  done
  for f in "$B/"./*.sh "$B"/*.mjs; do
    [ -f "$f" ] || continue
    case "$(basename "$f")" in
      bundle.sh|deliver-s3env.sh) continue ;;  # outils de la station : ils ne partent pas dans le bundle
      # W1-14 : les recettes et le banc de répétition restent sur la station.
      *.test.sh|*.test.mjs|*.rehearsal.sh|fake-s3.mjs|test-fakes.sh|rehearse-dataprep-proxy.mjs) continue ;;
      *) install -m 755 "$f" "$BUNDLE/inputs/scripts/$(basename "$f")" ;;
    esac
  done
  # Une seule copie de manifest-verify.mjs : à la racine d'inputs/ (bootstrap.sh
  # l'appelle par $IN/scripts/manifest-verify.mjs, on garde le chemin unique).
  [ -f "$BUNDLE/inputs/scripts/manifest-verify.mjs" ] || die "manifest-verify.mjs absent du bundle"
  if [ -f "$src/compose.yml" ]; then
    install -m 644 "$src/compose.yml" "$BUNDLE/inputs/compose/compose.yml"
  fi
  # exec-rehearsal (L2) : sur la VM B, run-b.sh tourne depuis inputs/scripts/
  # et y trouve stack.sh, replay.mjs, compare.mjs (scripts aplatis). stack.sh
  # lit la pile externe dans `$B/campaign/compose.ext.yml` : sans ce fichier,
  # `ext-up` mourait (« compose externe absent ») et la parité de B n'avait
  # aucune pile backend. Il n'était pas dans le bundle du tout.
  [ -f "$B/compose.ext.yml" ] || die "compose.ext.yml absent de $B (pile backend externe de la VM B)"
  # exec-rehearsal (L2) : run-b.sh lit `$B/expected-files-b.txt` pour décider
  # DONE ou PARTIAL. La boucle ci-dessus ne prend que *.sh et *.mjs : la liste
  # ne partait pas, et sur la VM B le contrôle de complétude ne voyait rien.
  local liste
  for liste in "$B"/expected-files-*.txt; do
    [ -f "$liste" ] || continue
    install -m 644 "$liste" "$BUNDLE/inputs/scripts/$(basename "$liste")"
  done
  [ -f "$BUNDLE/inputs/scripts/expected-files-b.txt" ] || die "expected-files-b.txt absent de $B (contrat de preuve de la VM B)"
  if roles_intersect "$REQUIRE,$USER_DATA_ROLES" c; then
    [ -f "$BUNDLE/inputs/scripts/expected-files-c.txt" ] || die "expected-files-c.txt absent de $B (contrat de preuve de la VM C)"
    [ -f "$BUNDLE/inputs/scripts/run-c.sh" ] && [ -f "$BUNDLE/inputs/scripts/load-merge.mjs" ] \
      || die "run-c.sh ou load-merge.mjs absent du bundle (VM C)"
    # bundle 19 : garde des corpus rejoués (préfixes de date, lecture seule) et
    # cas de parité qu'elle relit.
    [ -f "$BUNDLE/inputs/scripts/corpus-guard.mjs" ] && [ -f "$BUNDLE/inputs/scripts/cas.mjs" ] \
      || die "corpus-guard.mjs ou cas.mjs absent du bundle (VM C, garde des corpus rejoués)"
  fi
  if roles_intersect "$REQUIRE,$USER_DATA_ROLES" d; then
    # run-d : runner (bibliothèques run-c.sh et run-b.sh), contrat, requêtes
    # réelles, sonde S3, garde des corpus et cas de parité.
    local f
    for f in run-d.sh run-c.sh run-b.sh expected-files-d.txt realq.mjs s3probe.mjs corpus-guard.mjs load-merge.mjs; do
      [ -f "$BUNDLE/inputs/scripts/$f" ] || die "$f absent du bundle (VM D)"
    done
    [ -f "$BUNDLE/inputs/scripts/cas.mjs" ] || die "cas.mjs absent du bundle (VM D, cas de parité)"
  fi
  # run-e : classe synthétique prefix-oob (aucune valeur personnelle), livrée
  # avec les scripts ; runner run-e.sh (bibliothèque run-d.sh).
  local oob
  for oob in "$B"/realq-*.ndjson; do
    [ -f "$oob" ] || continue
    install -m 644 "$oob" "$BUNDLE/inputs/scripts/$(basename "$oob")"
  done
  if roles_intersect "$REQUIRE,$USER_DATA_ROLES" e; then
    local fe
    for fe in run-e.sh run-d.sh run-c.sh run-b.sh expected-files-e.txt realq.mjs s3probe.mjs corpus-guard.mjs load-merge.mjs realq-prefix-oob.ndjson; do
      [ -f "$BUNDLE/inputs/scripts/$fe" ] || die "$fe absent du bundle (VM E)"
    done
    [ -f "$BUNDLE/inputs/scripts/cas.mjs" ] || die "cas.mjs absent du bundle (VM E, cas de parité)"
  fi
  if [ "$BUILD_G" = 1 ] || [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ]; then
    local fg
    for fg in run-g.sh run-e.sh run-d.sh run-c.sh run-b.sh expected-files-g.txt g-cpu.mjs realq.mjs; do
      [ -f "$BUNDLE/inputs/scripts/$fg" ] || die "$fg absent du bundle (VM G)"
    done
  fi
  if [ "$BUILD_H" = 1 ]; then
    local fh
    for fh in run-h.sh h-runner.sh h-legs.mjs timed-search.mjs expected-files-h.txt; do
      [ -s "$BUNDLE/inputs/scripts/$fh" ] || die "Missing Run H file: $fh"
    done
  fi
  if [ "$BUILD_I" = 1 ]; then
    local fi
    for fi in run-i.sh i-parity.mjs h-legs.mjs timed-search.mjs expected-files-i.txt; do
      [ -s "$BUNDLE/inputs/scripts/$fi" ] || die "Missing Run I file: $fi"
    done
  fi
  if [ "$BUILD_J" = 1 ]; then
    local fj
    for fj in run-j.sh h-runner.sh h-legs.mjs h-report.mjs i-parity.mjs timed-search.mjs expected-files-j.txt; do
      [ -s "$BUNDLE/inputs/scripts/$fj" ] || die "Missing Run J file: $fj"
    done
    if [ "${RUN_J_VARIANT:-j}" = r ]; then
      [ -s "$BUNDLE/inputs/scripts/expected-files-r.txt" ] || die "Missing Recherches file: expected-files-r.txt"
    fi
    if [ "${RUN_J_VARIANT:-j}" = m ]; then
      for fj in replay-seal.mjs replay-run.mjs replay-report.mjs expected-files-m.txt; do
        [ -s "$BUNDLE/inputs/scripts/$fj" ] || die "Missing Run M file: $fj"
      done
      local dp_proj="$B/../../deces-dataprep/projects/deces-dataprep"
      if [ -d "$dp_proj" ]; then
        mkdir -p "$BUNDLE/inputs/dataprep/projects/deces-dataprep"
        cp -a "$dp_proj/." "$BUNDLE/inputs/dataprep/projects/deces-dataprep/"
        find "$BUNDLE/inputs/dataprep/projects/deces-dataprep" -type f | sort | while IFS= read -r _dpf; do
          record "$_dpf"
        done
      else
        log "WARNING: deces-dataprep project dir absent ($dp_proj)"
      fi
    fi
  fi
  install -D -m 644 "$B/compose.ext.yml" "$BUNDLE/inputs/scripts/campaign/compose.ext.yml"
  if [ -f "$src/surch.Dockerfile" ]; then
    install -m 644 "$src/surch.Dockerfile" "$BUNDLE/inputs/compose/surch.Dockerfile"
  fi
  if [ -f "$src/README.md" ]; then
    install -m 644 "$src/README.md" "$BUNDLE/inputs/compose/README-engine-bench.md"
  fi
  # Fixtures de référence (tranche 10 000, rejeu backend, mapping) : voir §3 B2.
  if [ -d "$src/fixtures" ]; then
    cp -a "$src/fixtures/." "$BUNDLE/inputs/fixtures/"
  fi
  # refs/ est hors git (userDB, disposable-mail) : jamais inclus par défaut.
  # bundle 17 : l'ancienne copie (`cp -a refs/. refs.tmp/` puis
  # `mv refs.tmp/. refs/`) n'avait jamais tourné : `mv` refuse une source en
  # `/.` (« ressource occupée »), l'échec, au milieu d'une liste `&&`,
  # n'arrêtait pas `set -e`, et `refs/` partait VIDE (fichiers restés dans
  # refs.tmp/, hors manifeste). On copie désormais les quatre fichiers que lit
  # le backend, et eux seuls, puis on exige qu'ils soient non vides.
  if [ "$WITH_REFS" = "1" ]; then
    [ -d "$REFS_SRC" ] || die "--with-refs demandé mais $REFS_SRC absent"
    local ref
    install -d -m 755 "$BUNDLE/inputs/refs"
    for ref in $REFS_FILES; do
      [ -s "$REFS_SRC/$ref" ] || die "--with-refs : référentiel absent ou vide : $REFS_SRC/$ref"
      install -m 644 "$REFS_SRC/$ref" "$BUNDLE/inputs/refs/$ref"
    done
    log "référentiels : $(for ref in $REFS_FILES; do printf '%s(%s) ' "$ref" "$(stat -c %s "$BUNDLE/inputs/refs/$ref")"; done)"
  fi
  record_tree "$BUNDLE/inputs/scripts"
  record_tree "$BUNDLE/inputs/fixtures"
  record_tree "$BUNDLE/inputs/compose"
  if [ "$WITH_REFS" = "1" ]; then
    record_tree "$BUNDLE/inputs/refs"
  fi
  return 0
}

# ---- 3. sources matchID (deces-backend) ------------------------------------
collect_matchid_src() {
  log "matchID : packages/deces-backend/src via git archive HEAD"
  local dirty
  dirty=$(git -C "$MATCHID_SRC" status --porcelain -- packages/deces-backend/src | wc -l)
  [ "$dirty" -eq 0 ] || die "packages/deces-backend/src n'est pas propre : le bundle doit partir d'un arbre connu"
  git -C "$MATCHID_SRC" archive HEAD packages/deces-backend/src | tar -x -C "$BUNDLE/inputs/matchid"
  [ -f "$BUNDLE/inputs/matchid/packages/deces-backend/src/buildRequest.ts" ] \
    || die "buildRequest.ts absent de l'archive"
  record_tree "$BUNDLE/inputs/matchid"
}

# ---- 4. sous-ensemble surch au commit du harnais ---------------------------
collect_surch() {
  log "surch : sous-ensemble au commit du harnais $SURCH_HARNESS_COMMIT (git archive)"
  [ -d "$SURCH_SRC/.git" ] || die "dépôt surch introuvable : $SURCH_SRC"
  git -C "$SURCH_SRC" cat-file -e "$SURCH_HARNESS_COMMIT^{commit}" 2>/dev/null \
    || die "commit $SURCH_HARNESS_COMMIT absent de $SURCH_SRC"
  # `*.py` exclu du sous-ensemble (revue R19) : la campagne n'ajoute aucun
  # Python, `scripts/matchid` en contient un (oracle Elasticsearch) que rien
  # n'appelle ici.
  git -C "$SURCH_SRC" archive "$SURCH_HARNESS_COMMIT" -- \
      deploy/bench-local \
      scripts/matchid \
      scripts/bench/deces-backend-load.ts \
      tests/matchid_compat/deces/mapping_real.json \
      tests/matchid_compat/replays/deces_backend.json \
      tests/matchid_compat/deces/slice-10000-backend.ndjson.gz \
    | tar -x --exclude='*.py' -C "$BUNDLE/inputs/surch"
  for need in deploy/bench-local/fair-ab.sh deploy/bench-local/vm-surch-ci.sh \
              scripts/bench/deces-backend-load.ts scripts/matchid/gen-deces-backend-load.ts \
              tests/matchid_compat/deces/mapping_real.json \
              tests/matchid_compat/replays/deces_backend.json; do
    [ -s "$BUNDLE/inputs/surch/$need" ] || die "pièce surch absente : $need"
  done
  local py
  py=$(find "$BUNDLE/inputs/surch" -name '*.py' | head -3)
  [ -z "$py" ] || die "fichier Python dans le sous-ensemble surch : $py"
  record_tree "$BUNDLE/inputs/surch"
}

# ---- 5. b1_oracle (bâti par L0) --------------------------------------------
collect_oracle() {
  local oracle=${ORACLE:-$BENCH_CACHE/cargo/release/b1_oracle} attest sha want schema delai
  [ -x "$oracle" ] || die "b1_oracle absent : $oracle (L0 doit l'avoir bâti)"
  log "oracle : $oracle"
  install -m 755 "$oracle" "$BUNDLE/inputs/oracle/b1_oracle"
  record "$BUNDLE/inputs/oracle/b1_oracle"
  # exec-rehearsal (R9) : run-b.sh lit l'attestation À CÔTÉ du binaire
  # (`inputs/oracle/b1_oracle.patch.json`, écrite par oracle-build.sh). Sans
  # elle, C2 reste OPEN (délai interne de 5 s non prouvé). Elle n'entre dans le
  # bundle que si elle décrit CE binaire (même sha256) et le délai de 120 s ;
  # sinon le bundle part sans elle, et le dit.
  attest=${ORACLE_ATTESTATION:-$(dirname -- "$oracle")/b1_oracle.patch.json}
  if [ ! -s "$attest" ]; then
    log "ATTENTION oracle sans attestation ($attest absent) : C2 restera OPEN sur la VM B (lancer campaign/oracle-build.sh)"
    return 0
  fi
  sha=$(sha256sum "$oracle" | cut -d' ' -f1)
  want=$(jq -r '.binary_sha256 // ""' "$attest" 2>/dev/null || true)
  schema=$(jq -r '.schema // ""' "$attest" 2>/dev/null || true)
  delai=$(jq -r '.search_timeout_s // 0' "$attest" 2>/dev/null || true)
  if [ "$schema" != "bench.oracle-patch.v1" ] || [ "$want" != "$sha" ] || [ "$delai" != "120" ]; then
    log "ATTENTION attestation d'oracle refusée (schéma '$schema', délai ${delai}s, empreinte ${want:-absente} ≠ binaire $sha) : non embarquée"
    return 0
  fi
  install -m 644 "$attest" "$BUNDLE/inputs/oracle/b1_oracle.patch.json"
  record "$BUNDLE/inputs/oracle/b1_oracle.patch.json"
  log "oracle attesté : délai ${delai}s, binaire $sha"
}

# ---- 6. outillage : node 22, tsx empaqueté, s5cmd --------------------------
collect_toolchain() {
  local tc=$BUNDLE/inputs/toolchain tarball cache_tarball
  log "outillage : node $NODE_VERSION, tsx ($TSX_SPEC), s5cmd"
  mkdir -p "$tc/bin" "$tc/tsx"

  # node : tarball officiel linux-x64, gardé dans le cache pour être rejouable.
  cache_tarball=$BENCH_CACHE/campaign-v1/node-v$NODE_VERSION-linux-x64.tar.xz
  if [ ! -s "$cache_tarball" ]; then
    timeout 600 curl -fsSL --retry 3 \
      -o "$cache_tarball.part" \
      "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" \
      || die "téléchargement de node v$NODE_VERSION impossible"
    mv "$cache_tarball.part" "$cache_tarball"
  fi
  timeout 300 tar -xf "$cache_tarball" -C "$tc"
  mv "$tc/node-v$NODE_VERSION-linux-x64" "$tc/node"

  # tsx : installé DANS le bundle (aucune dépendance ajoutée au dépôt), avec ses
  # propres dépendances (esbuild) puisqu'il tourne seul sur la VM.
  if ! npm install --silent --no-audit --no-fund --prefix "$tc/tsx" "$TSX_SPEC" >/dev/null 2>&1; then
    die "installation de $TSX_SPEC dans le bundle impossible"
  fi
  [ -f "$tc/tsx/node_modules/tsx/dist/cli.mjs" ] || die "tsx/dist/cli.mjs absent après installation"

  # s5cmd : binaire public unique, copié tel quel depuis la workstation.
  command -v s5cmd >/dev/null || die "s5cmd absent de la workstation"
  install -m 755 "$(command -v s5cmd)" "$tc/bin/s5cmd"

  # wrappers : un seul répertoire dans PATH, aucune hypothèse sur le cwd
  cat > "$tc/bin/tsx" <<'W'
#!/usr/bin/env bash
# tsx du bundle : node + tsx/dist/cli.mjs, sans npx ni npm sur la VM.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
exec "$here/node/bin/node" "$here/tsx/node_modules/tsx/dist/cli.mjs" "$@"
W
  chmod 755 "$tc/bin/tsx"
  cat > "$tc/bin/node" <<'W'
#!/usr/bin/env bash
# node du bundle (même binaire que node/bin/node, exposé dans bin/).
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
exec "$here/node/bin/node" "$@"
W
  chmod 755 "$tc/bin/node"

  NODE_VERSION_RESOLVED=$("$tc/bin/node" --version | sed 's/^v//')
  TSX_VERSION=$("$tc/bin/node" -e 'console.log(require(process.argv[1]).version)' "$tc/tsx/node_modules/tsx/package.json")
  S5CMD_VERSION=$(timeout 30 "$tc/bin/s5cmd" version 2>/dev/null | head -1 | awk '{print $NF}')
  log "outillage résolu : node $NODE_VERSION_RESOLVED, tsx $TSX_VERSION, s5cmd ${S5CMD_VERSION:-?}"

  # Objet `$S3_PREFIX/toolchain.tar.zst` : la VM le télécharge par curl sigv4
  # puis vérifie l'empreinte reçue dans le user-data (revue R4 : 55 Mo ne
  # passent plus par `write_files`). Une seule empreinte suffit (2 700 fichiers
  # dedans) : lister node fichier par fichier ferait 2 700 entrées pour la même
  # preuve.
  tarball=$BUNDLE/toolchain.tar.zst
  timeout 600 tar --zstd -cf "$tarball" -C "$tc" .
  PAYLOAD_BYTES=$(stat -c %s "$tarball")
  PAYLOAD_SHA=$(sha "$tarball")
  log "outillage : $tarball ($PAYLOAD_BYTES octets, sha256 $PAYLOAD_SHA)"
  # Le contenu dépaqueté ne reste pas dans inputs/ : il doublerait la poussée
  # S3 pour la même charge utile, et la VM le dépaquette depuis le tarball.
  rm -rf "$tc"
  rmdir "$BUNDLE/inputs/toolchain" 2>/dev/null || true
}

# --reuse : même toolchain.tar.zst, donc même TOOLCHAIN_SHA256 dans le user-data
# et aucun objet à repousser. Lien dur si possible (même système de fichiers).
collect_toolchain_reuse() {
  local src=$REUSE_DIR/toolchain.tar.zst want got
  want=$(jq -r '.payload.sha256 // ""' "$REUSE_DIR/manifest.json")
  [ -s "$src" ] || die "--reuse : toolchain.tar.zst absent de $REUSE_DIR"
  got=$(sha "$src")
  [ "$got" = "$want" ] || die "--reuse : toolchain.tar.zst ($got) ≠ manifeste repris ($want)"
  if [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ]; then
    local runtime
    runtime=$(mktemp -d "$STAGE/h-toolchain.XXXXXX")
    tar --zstd -xf "$src" -C "$runtime" ./bin ./tsx ./node/bin/node ./node/LICENSE
    tar --zstd -cf "$BUNDLE/toolchain.tar.zst" -C "$runtime" .
    tar --zstd -tf "$BUNDLE/toolchain.tar.zst" | awk '
      /\.py\/?$/ || /(^|\/)node-gyp(\/|$)/ { forbidden = 1 }
      $0 == "./node/bin/node" { node = 1 }
      $0 == "./bin/s5cmd" { s5cmd = 1 }
      $0 == "./tsx/node_modules/tsx/dist/cli.mjs" { tsx = 1 }
      END { exit (forbidden || !node || !s5cmd || !tsx) }
    ' || die "Unexpected runtime archive members"
    "$runtime/bin/tsx" --version >/dev/null
    "$runtime/bin/s5cmd" version >/dev/null
    rm -rf -- "$runtime"
    want=$(sha "$BUNDLE/toolchain.tar.zst")
  else
    cp -l "$src" "$BUNDLE/toolchain.tar.zst" 2>/dev/null || cp -p "$src" "$BUNDLE/toolchain.tar.zst" \
      || die "--reuse : copie de toolchain.tar.zst impossible"
  fi
  PAYLOAD_BYTES=$(stat -c %s "$BUNDLE/toolchain.tar.zst")
  PAYLOAD_SHA=$want
  NODE_VERSION_RESOLVED=$(jq -r '.toolchain.node // empty' "$REUSE_DIR/manifest.json")
  TSX_VERSION=$(jq -r '.toolchain.tsx // empty' "$REUSE_DIR/manifest.json")
  S5CMD_VERSION=$(jq -r '.toolchain.s5cmd // empty' "$REUSE_DIR/manifest.json")
  rmdir "$BUNDLE/inputs/toolchain" 2>/dev/null || true
  log "outillage repris : $PAYLOAD_BYTES octets, sha256 $PAYLOAD_SHA (node $NODE_VERSION_RESOLVED, tsx $TSX_VERSION)"
}

# ---- 7. images -------------------------------------------------------------
IMAGES_JSON='[]'
MISSING_IMAGES=''

collect_images() {
  log "images : docker save --platform linux/amd64 + identité lue dans l'archive"
  local surch_src es_src
  surch_src=$(image_source "$SURCH_IMAGE_REF" "$SURCH_TAG") \
    || die "image surch absente : $SURCH_IMAGE_REF ni $SURCH_TAG (docker pull par digest, ou docker load des tarballs)"
  es_src=$(image_source "$ES_IMAGE_REF" "$ES_TAG") \
    || die "image ES absente : $ES_IMAGE_REF ni $ES_TAG (docker pull par digest, ou docker load des tarballs)"
  docker tag "$surch_src" "$SURCH_TAG"
  docker tag "$es_src" "$ES_TAG"

  # Rôles : VM A = surch, ES, alpine (le `du` du run-a) ; VM B ajoute le backend
  # et les images du compose externe (redis, curl). analysis-b : alpine:3 sert
  # aussi le `chown` du volume surch sur B et C (--pull=never) ; VM C = B.
  local -a plan=(
    "$SURCH_TAG|$SURCH_IMAGE_REF|$SURCH_DIGEST|$CORE_IMAGE_ROLES"
    "$ES_TAG|$ES_IMAGE_REF|$ES_DIGEST|$CORE_IMAGE_ROLES"
  )
  local aux
  for aux in $AUX_IMAGES; do
    plan+=("$aux|$aux||$CORE_IMAGE_ROLES")
  done
  plan+=("$BACKEND_IMAGE|$BACKEND_IMAGE||$BACKEND_IMAGE_ROLES")
  if [ "$BUILD_J" = 1 ] && [ "${RUN_J_VARIANT:-j}" = m ]; then
    plan+=("$DATAPREP_BACKEND_IMAGE|$DATAPREP_BACKEND_IMAGE||j-dataprep")
  fi

  local item tag source pinned digest roles file missing='' info
  local -a required_missing=()
  local ndjson=$BENCH_CACHE/campaign-v1/images.ndjson
  : > "$ndjson"
  for item in "${plan[@]}"; do
    tag=${item%%|*}
    source=$(printf '%s' "$item" | cut -d'|' -f2)
    digest=$(printf '%s' "$item" | cut -d'|' -f3)
    roles=$(printf '%s' "$item" | cut -d'|' -f4)
    # W1-12 (complément) : la référence épinglée si elle est là, sinon
    # l'étiquette de campagne (une archive `docker save` ne restitue aucun
    # RepoDigest).
    pinned=$source
    source=$(image_source "$pinned" "$tag" 2>/dev/null) || source=
    if [ -z "$source" ]; then
      missing="$missing $pinned($roles)"
      jq -nc --arg ref "$pinned" --arg tag "$tag" --arg roles "$roles" \
        '{ref:$ref, tag:$tag, roles:($roles|split(",")), missing:true}' >> "$ndjson"
      if roles_intersect "$roles" "$REQUIRE"; then required_missing+=("$pinned"); fi
      continue
    fi
    file="$BUNDLE/inputs/images/$(printf '%s' "$tag" | tr '/:@' '___').tar"
    # `--platform linux/amd64` : la workstation a un magasin containerd et
    # l'image ES n'a pas de contenu arm64 local ; sans ce drapeau, l'archive
    # n'est pas celle que la VM exécutera (revue R3).
    timeout 1800 docker save --platform linux/amd64 -o "$file" "$tag" || die "docker save en échec : $tag"
    record "$file"
    info=$(node "$B/image-digests.mjs" "$file") \
      || die "identité illisible dans l'archive de $tag (image-digests.mjs)"
    jq -nc --arg ref "$source" --arg tag "$tag" --arg digest "$digest" \
      --arg id "$(docker image inspect --format '{{.Id}}' "$source")" \
      --arg file "images/$(basename "$file")" --arg roles "$roles" \
      --argjson bytes "$(stat -c %s "$file")" --arg sha256 "$(sha "$file")" \
      --argjson info "$info" \
      '{ref:$ref, tag:$tag, digest:(if $digest == "" then null else $digest end), id:$id,
        file:$file, roles:($roles|split(",")), bytes:$bytes, sha256:$sha256,
        archive:{layout:$info.layout, platform:$info.platform,
                 config_digest:$info.config_digest, manifest_digest:$info.manifest_digest,
                 diff_ids:$info.diff_ids}}' >> "$ndjson"
  done
  IMAGES_JSON=$(jq -sc '.' "$ndjson") || die "lecture de $ndjson impossible"
  if [ -n "$missing" ]; then
    MISSING_IMAGES=$(printf '%s' "$missing" | sed 's/^ //')
    log "AVERTISSEMENT images absentes localement, non embarquées :$missing"
  fi
  if [ "${#required_missing[@]}" -gt 0 ]; then
    die "images exigées par --require=$REQUIRE absentes : ${required_missing[*]}"
  fi
}

# --reuse : les archives `docker save` du bundle repris, octet pour octet, et
# leur entrée `images[]` (identité d'archive comprise) recopiée sans recalcul.
# Chaque archive est d'abord revérifiée contre le manifeste repris.
collect_images_reuse() {
  log "images : archives reprises de $REUSE_DIR (aucun docker save, empreintes inchangées)"
  local rel want bytes file n=0
  while IFS=$'\t' read -r rel want bytes; do
    [ -n "$rel" ] || continue
    file=$REUSE_DIR/inputs/$rel
    [ -s "$file" ] || die "--reuse : archive absente : $file"
    [ "$(stat -c %s "$file")" = "$bytes" ] || die "--reuse : taille de $rel ≠ manifeste repris ($bytes)"
    [ "$(sha "$file")" = "$want" ] || die "--reuse : empreinte de $rel ≠ manifeste repris ($want)"
    mkdir -p "$(dirname -- "$BUNDLE/inputs/$rel")"
    cp -l "$file" "$BUNDLE/inputs/$rel" 2>/dev/null || cp -p "$file" "$BUNDLE/inputs/$rel" \
      || die "--reuse : copie de $rel impossible"
    record "$BUNDLE/inputs/$rel"
    n=$((n + 1))
  done < <(jq -r --argjson neuf "$NEW_SURCH" '.surch.tag as $old | .images[] | select(.missing != true)
      | select($neuf == 0 or .tag != $old) | [.file, .sha256, (.bytes | tostring)] | @tsv' "$REUSE_DIR/manifest.json")
  [ "$n" -gt 0 ] || die "--reuse : aucune archive d'image dans le manifeste repris"
  IMAGES_JSON=$(jq -c --argjson neuf "$NEW_SURCH" '.surch.tag as $old | [.images[] | select($neuf == 0 or .tag != $old)]' "$REUSE_DIR/manifest.json") \
    || die "--reuse : images[] illisible"
  if [ "$NEW_SURCH" = 1 ] && [ "$H_SURCH_PRESENT" = 1 ]; then
    # Nouvelle image surch : docker save de la référence épinglée, identité lue
    # dans l'archive (comme collect_images), entrée ajoutée aux reprises.
    local file info src docker_api layers
    local -a save_platform=(--platform linux/amd64) archive_options=()
    src=${SURCH_LOCAL_SOURCE:-$SURCH_IMAGE_REF}
    docker tag "$src" "$SURCH_TAG" || die "docker tag $src $SURCH_TAG en échec"
    file="$BUNDLE/inputs/images/$(printf '%s' "$SURCH_TAG" | tr '/:@' '___').tar"
    if [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ]; then
      docker_api=$(docker version --format '{{.Server.APIVersion}}') || die "Docker API version unavailable"
      if [[ "$docker_api" =~ ^1\.([0-9]+)$ ]] && [ "${BASH_REMATCH[1]}" -lt 48 ]; then
        [ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$src")" = linux/amd64 ] \
          || die "Pinned linux/amd64 image required"
        save_platform=()
        archive_options=(--allow-legacy)
        log "Image export: Docker API $docker_api, platform checked against the archive"
      fi
    fi
    timeout 1800 docker save "${save_platform[@]}" -o "$file" "$SURCH_TAG" || die "docker save en échec : $SURCH_TAG"
    info=$(node "$B/image-digests.mjs" "$file" "${archive_options[@]}") || die "identité illisible dans l'archive de $SURCH_TAG (image-digests.mjs)"
    if [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ]; then
      if [ "${RUN_J_VARIANT:-j}" = m ] && [ -z "$H_SURCH_CONFIG" ]; then
        die "Run M requires M_SURCH_CONFIG (linux/amd64 image config sha256 for surch 30c85e8)"
      fi
      if [ "$H_SURCH_CONFIG" = auto ]; then
        H_SURCH_CONFIG=$(jq -er '
          select(.platform == {os:"linux", architecture:"amd64"} and .config_digest == .config_sha256)
          | .config_digest
        ' <<< "$info") || die "Run M indexing: cannot derive verified linux/amd64 config digest from saved archive"
        log "Run M indexing: resolved candidate config digest from archive: $H_SURCH_CONFIG"
      else
        jq -e --arg config "$H_SURCH_CONFIG" '
          .platform == {os:"linux", architecture:"amd64"}
          and .config_digest == $config and .config_sha256 == $config
        ' <<< "$info" >/dev/null || die "Run H archive config differs from the pinned image"
      fi
    fi
    if [ "${#archive_options[@]}" -ne 0 ]; then
      layers=$(docker image inspect --format '{{json .RootFS.Layers}}' "$src") || die "Pinned image layers unavailable"
      jq -e --argjson layers "$layers" '
        .platform == {os:"linux", architecture:"amd64"}
        and .config_digest == .config_sha256 and .diff_ids == $layers' <<< "$info" >/dev/null \
        || die "Run H archive differs from the pinned linux/amd64 image"
    fi
    record "$file"
    IMAGES_JSON=$(jq -c --arg ref "$SURCH_IMAGE_REF" --arg tag "$SURCH_TAG" --arg digest "$SURCH_DIGEST" \
      --arg id "$(docker image inspect --format '{{.Id}}' "$src")" --arg file "images/$(basename "$file")" \
      --argjson bytes "$(stat -c %s "$file")" --arg sha256 "$(sha "$file")" --argjson info "$info" \
      --argjson extra "$( { roles_intersect "$REQUIRE,$USER_DATA_ROLES" d && printf 'd\n'; roles_intersect "$REQUIRE,$USER_DATA_ROLES" e && printf 'e\n'; } | jq -R . | jq -sc . )" \
      '. + [{ref:$ref, tag:$tag, digest:$digest, id:$id, file:$file, roles:(["a","b","c"] + $extra), bytes:$bytes, sha256:$sha256,
             archive:{layout:$info.layout, platform:$info.platform, config_digest:$info.config_digest,
                      manifest_digest:$info.manifest_digest, diff_ids:$info.diff_ids}}]' <<< "$IMAGES_JSON") \
      || die "--new-surch : entrée d'image illisible"
    log "image surch nouvelle : $SURCH_TAG ← $SURCH_IMAGE_REF ($(stat -c %s "$file") octets, config $(jq -r '.config_digest' <<< "$info"))"
    if [ "${RUN_J_VARIANT:-j}" = m ]; then
      if m_needs_baseline_image; then
      local b_src b_file b_info
      b_src=$(image_source "$SURCH_BASELINE_REF" "$SURCH_BASELINE_TAG" 2>/dev/null) \
        || die "Run M baseline image absent: $SURCH_BASELINE_REF ni $SURCH_BASELINE_TAG"
      docker tag "$b_src" "$SURCH_BASELINE_TAG" || die "docker tag $b_src $SURCH_BASELINE_TAG en échec"
      b_file="$BUNDLE/inputs/images/$(printf '%s' "$SURCH_BASELINE_TAG" | tr '/:@' '___').tar"
      timeout 1800 docker save "${save_platform[@]}" -o "$b_file" "$SURCH_BASELINE_TAG" || die "docker save en échec : $SURCH_BASELINE_TAG"
      b_info=$(node "$B/image-digests.mjs" "$b_file" "${archive_options[@]}") || die "identité illisible dans l'archive de $SURCH_BASELINE_TAG (image-digests.mjs)"
      if [ "$SURCH_BASELINE_CONFIG" = auto ]; then
        SURCH_BASELINE_CONFIG=$(jq -er '
          select(.platform == {os:"linux", architecture:"amd64"} and .config_digest == .config_sha256)
          | .config_digest
        ' <<< "$b_info") || die "Run M indexing: cannot derive verified linux/amd64 baseline config digest from saved archive"
        log "Run M indexing: resolved baseline config digest from archive: $SURCH_BASELINE_CONFIG"
      else
        jq -e --arg config "$SURCH_BASELINE_CONFIG" '
          .platform == {os:"linux", architecture:"amd64"}
          and .config_digest == $config and .config_sha256 == $config
        ' <<< "$b_info" >/dev/null || die "Run M baseline archive config differs from pinned baseline image"
      fi
      record "$b_file"
      IMAGES_JSON=$(jq -c --arg ref "$SURCH_BASELINE_REF" --arg tag "$SURCH_BASELINE_TAG" --arg digest "$SURCH_BASELINE_DIGEST" \
        --arg id "$(docker image inspect --format '{{.Id}}' "$b_src")" --arg file "images/$(basename "$b_file")" \
        --argjson bytes "$(stat -c %s "$b_file")" --arg sha256 "$(sha "$b_file")" --argjson info "$b_info" \
        '. + [{ref:$ref, tag:$tag, digest:$digest, id:$id, file:$file, roles:["j"], bytes:$bytes, sha256:$sha256,
               archive:{layout:$info.layout, platform:$info.platform, config_digest:$info.config_digest,
                        manifest_digest:$info.manifest_digest, diff_ids:$info.diff_ids}}]' <<< "$IMAGES_JSON") \
        || die "Run M baseline image entry failed"
      log "image surch baseline (Run L) : $SURCH_BASELINE_TAG ← $SURCH_BASELINE_REF ($(stat -c %s "$b_file") octets)"
      else
        log "Run M scaling run ($M_BUILD_SLOTS_LIST): baseline surch image skipped (single-image scaling)"
      fi
      local dp_src dp_file dp_info
      dp_src=$(image_source "$DATAPREP_BACKEND_IMAGE" "$DATAPREP_BACKEND_IMAGE" 2>/dev/null || true)
      if [ -n "$dp_src" ]; then
        dp_file="$BUNDLE/inputs/images/$(printf '%s' "$DATAPREP_BACKEND_IMAGE" | tr '/:@' '___').tar"
        timeout 1800 docker save "${save_platform[@]}" -o "$dp_file" "$DATAPREP_BACKEND_IMAGE" \
          || die "docker save en échec : $DATAPREP_BACKEND_IMAGE"
        dp_info=$(node "$B/image-digests.mjs" "$dp_file" "${archive_options[@]}") \
          || die "identité illisible dans l'archive de $DATAPREP_BACKEND_IMAGE (image-digests.mjs)"
        record "$dp_file"
        IMAGES_JSON=$(jq -c --arg ref "$DATAPREP_BACKEND_IMAGE" --arg tag "$DATAPREP_BACKEND_IMAGE" \
          --arg id "$(docker image inspect --format '{{.Id}}' "$dp_src")" --arg file "images/$(basename "$dp_file")" \
          --argjson bytes "$(stat -c %s "$dp_file")" --arg sha256 "$(sha "$dp_file")" --argjson info "$dp_info" \
          '. + [{ref:$ref, tag:$tag, digest:null, id:$id, file:$file, roles:["j-dataprep"], bytes:$bytes, sha256:$sha256,
                 archive:{layout:$info.layout, platform:$info.platform, config_digest:$info.config_digest,
                          manifest_digest:$info.manifest_digest, diff_ids:$info.diff_ids}}]' <<< "$IMAGES_JSON") \
          || die "Run M dataprep image entry failed"
        log "image dataprep backend : $DATAPREP_BACKEND_IMAGE ($(stat -c %s "$dp_file") octets, roles=[j-dataprep])"
      else
        log "WARNING: $DATAPREP_BACKEND_IMAGE absent locally — m-build-* VMs will docker pull it from Docker Hub (ops path)"
      fi
    fi
  fi
  if roles_intersect "$REQUIRE,$USER_DATA_ROLES" c; then
    # run-c : la VM C charge ce que charge B (bootstrap : .roles contient
    # VM_ROLE), plus alpine:3 (chown du volume surch, --pull=never).
    IMAGES_JSON=$(jq -c 'map(if (.roles | index("b")) != null or .tag == "alpine:3" or (.ref // "") == "alpine:3"
                            then .roles = ((.roles + ["b","c"]) | unique) else . end)' <<< "$IMAGES_JSON") \
      || die "--reuse : rôles des images illisibles"
    log "rôles des images étendus à c : $(jq -r 'map("\(.tag)=\(.roles | join(","))") | join(" ")' <<< "$IMAGES_JSON")"
  fi
  if [ "$BUILD_H" = 1 ] && [ "$H_SURCH_PRESENT" = 0 ]; then
    IMAGES_JSON=$(jq -c --arg ref "$SURCH_IMAGE_REF" --arg tag "$SURCH_TAG" --arg digest "$SURCH_DIGEST" \
      '. + [{ref:$ref,tag:$tag,digest:$digest,roles:["h"],missing:true}]' <<< "$IMAGES_JSON")
  fi
  local role_de
  for role_de in d e g h i j; do
    roles_intersect "$REQUIRE,$USER_DATA_ROLES" "$role_de" || continue
    # run-d, run-e : la VM charge ce que charge C : les images de B, alpine:3
    # (chown du volume surch, --pull=never) et surch.
    IMAGES_JSON=$(jq -c --arg r "$role_de" 'map(if (.roles | index("b")) != null or (.roles | index("c")) != null or (.roles | index("d")) != null or .tag == "alpine:3" or (.ref // "") == "alpine:3"
                            then .roles = ((.roles + [$r]) | unique) else . end)' <<< "$IMAGES_JSON") \
      || die "--reuse : rôles des images illisibles ($role_de)"
    log "rôles des images étendus à $role_de : $(jq -r 'map("\(.tag)=\(.roles | join(","))") | join(" ")' <<< "$IMAGES_JSON")"
  done
  MISSING_IMAGES=$(jq -r '(.imagesMissing // []) | join(" ")' "$REUSE_DIR/manifest.json")
  if [ "$H_SURCH_PRESENT" = 0 ]; then MISSING_IMAGES="${MISSING_IMAGES:+$MISSING_IMAGES }$SURCH_IMAGE_REF"; fi
  log "images reprises : $n archive(s)"
}

# ---- 8. corpus -------------------------------------------------------------
CORPUS_SHA=''
CORPUS_BYTES=0
collect_corpus() {
  [ -s "$CORPUS" ] || die "corpus introuvable : $CORPUS"
  log "corpus : empreinte de $CORPUS (2,09 Go, une passe)"
  CORPUS_SHA=$(sha "$CORPUS")
  CORPUS_BYTES=$(stat -c %s "$CORPUS")
  log "corpus sha256 $CORPUS_SHA, $CORPUS_BYTES octets, $CORPUS_DOCS docs (plan §1)"
}

# ---- 9. manifeste ----------------------------------------------------------
surch_env_json() {
  # B12 est répondu (addendum surch, 2026-12-05) : les valeurs sont inscrites
  # sous leurs NOMS DE VARIABLE DE CONTENEUR, avec leur statut. Ce n'est plus
  # « déduit des valeurs par défaut du harnais » (revue R19).
  if [ -n "$SURCH_ENV_FILE" ]; then
    [ -s "$SURCH_ENV_FILE" ] || die "fichier --surch-env introuvable : $SURCH_ENV_FILE"
    # fix3 : conditions de mesure confirmées par surch le 2026-12-07 — les
    # bascules restent à leur défaut, donc ABSENTES.
    # run-c : SURCH_SOURCE_FETCH_PROFILE* reste absente pour les deux moteurs.
    if jq -e 'keys | any(test("^SURCH_(FUZZY_UNION|ORDERED_SORT|SOURCE_FETCH_PROFILE)"))' "$SURCH_ENV_FILE" >/dev/null 2>&1; then
      die "--surch-env pose SURCH_FUZZY_UNION*, SURCH_ORDERED_SORT* ou SURCH_SOURCE_FETCH_PROFILE* : interdit (défauts exigés, addendum 2026-12-07)"
    fi
    if [ "$BUILD_J" = 1 ] && jq -e 'keys | any(test("^SURCH_PHASE_METRICS"))' "$SURCH_ENV_FILE" >/dev/null 2>&1; then
      die "--surch-env sets SURCH_PHASE_METRICS*: forbidden for Run J (must be absent)"
    fi
    jq -e 'type == "object" and all(.[]; type == "string")' "$SURCH_ENV_FILE" >/dev/null 2>&1 \
      || die "--surch-env : objet { NOM: \"valeur\" } attendu (valeurs en chaînes)"
    jq -c --arg src "campaign-v1 B12 (--surch-env $(basename "$SURCH_ENV_FILE"), sha256 $(sha "$SURCH_ENV_FILE"))" \
      --argjson is_j "$BUILD_J" \
      '{values: ., source:$src, status:"confirmed",
            unset_required:(["SURCH_FUZZY_UNION","SURCH_ORDERED_SORT","SURCH_SOURCE_FETCH_PROFILE"] + (if $is_j == 1 then ["SURCH_PHASE_METRICS"] else [] end))}' "$SURCH_ENV_FILE"
    return 0
  fi
  jq -nc '{
    values: {
      SURCH_ELASTIC_PRODUCT_COMPAT: "1",
      SURCH_SOURCE_COMPRESS: "1",
      SURCH_POSTINGS_DISK: "1",
      SURCH_FLUSH_BUDGET_BYTES: "268435456",
      SURCH_MERGE_FANIN: "8",
      SURCH_DENSIFY_BUDGET_DOCS: "1000000",
      SURCH_MERGE_MAX_DOCS: "7000000",
      SURCH_DATA_DIR: "<volume monté sur /tmp>/data (indexation, restauration)",
      SURCH_PORT: "9200 (conteneur restauré)"
    },
    image_env: { MALLOC_CONF: "background_thread:true,dirty_decay_ms:0,muzzy_decay_ms:0 (valeur de l'"'"'image)" },
    unset_required: ["SURCH_FUZZY_UNION", "SURCH_ORDERED_SORT", "SURCH_SOURCE_FETCH_PROFILE"],
    unset_reason: "defaults enable the merged fuzzy dictionaries and the ordered term-walk sort (addendum-image-25eca75.md, Measurement conditions confirmed by surch, 2026-12-07)",
    source: "campaign-v1/addendum-surch-inputs.md (run 28.9M validé + vm-surch-ci.sh@d209516:81-82) + addendum-image-25eca75.md (2026-12-07)",
    status: "confirmed by surch (addendum)"
  }'
}

# ---- VM D : échantillon de requêtes réelles -----------------------------------
# Données personnelles (noms saisis) : copié en mode 600 sous inputs/private/,
# empreinté dans le manifeste comme tout intrant, jamais scanné ni imprimé
# (le scan de secrets ne lit pas inputs/private). Il ne part que dans le préfixe
# privé du bucket de campagne (supprimé à la clôture), jamais dans le dépôt.
collect_realq() {
  [ -n "$REALQ_FILE" ] || return 0
  local dest=$BUNDLE/inputs/private/realq/es-requests.ndjson
  install -d -m 700 "$BUNDLE/inputs/private" "$BUNDLE/inputs/private/realq"
  install -m 600 "$REALQ_FILE" "$dest"
  record "$dest"
  log "requêtes réelles : échantillon $(wc -l < "$dest") ligne(s), $(stat -c %s "$dest") octets, sha256 $(sha "$dest") (inputs/private/realq/, mode 600)"
}

collect_g_bodies() {
  [ "$BUILD_G" = 1 ] || [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ] || return 0
  if [ "${RUN_J_VARIANT:-j}" = m ]; then
    log "Run M: skips Run G/H private sample (replays sealed capture pack instead)"
    return 0
  fi
  local dest=$BUNDLE/inputs/private/realq/g-bodies.ndjson
  install -d -m 700 "$BUNDLE/inputs/private" "$BUNDLE/inputs/private/realq"
  install -m 600 "$G_BODIES_FILE" "$dest"
  record "$dest"
  log "Run G sample: $(wc -l < "$dest") rows under inputs/private/realq/ (mode 600)"
  if { [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ]; } && [ -n "$H_EXTRA_BODIES_FILE" ]; then
    dest=$BUNDLE/inputs/private/realq/h-extra-bodies.ndjson
    install -m 600 "$H_EXTRA_BODIES_FILE" "$dest"
    record "$dest"
  fi
}

manifest_surch_env() {
  surch_env_json | jq -c --argjson g "$(( BUILD_G + BUILD_H + BUILD_I + BUILD_J ))" --argjson is_j "$BUILD_J" '
    if $g == 0 then . else
      .values = ({RUST_LOG:"warn,surch_api=info"} + .values) |
      .values += {SURCH_POSTINGS_DISK:"1", SURCH_IDMAP_DISK:"1",
                  SURCH_PREFIX_DISK:"1", SURCH_SOURCE_COMPRESS:"1"} |
      if $is_j == 1 and ((.unset_required | index("SURCH_PHASE_METRICS")) == null) then
        .unset_required += ["SURCH_PHASE_METRICS"]
      else . end
    end'
}

write_manifest() {
  log "manifeste : $BUNDLE/manifest.json"
  local surch_id es_id backend_id surch_digest es_digest files_json
  surch_id=$(docker image inspect --format '{{.Id}}' "$SURCH_IMAGE_REF" 2>/dev/null || echo absent)
  es_id=$(docker image inspect --format '{{.Id}}' "$ES_IMAGE_REF" 2>/dev/null || echo absent)
  backend_id=$(docker image inspect --format '{{.Id}}' "$BACKEND_IMAGE" 2>/dev/null || echo absent)
  surch_digest=$(docker image inspect --format '{{index .RepoDigests 0}}' "$SURCH_IMAGE_REF" 2>/dev/null || echo "$SURCH_DIGEST")
  es_digest=$(docker image inspect --format '{{index .RepoDigests 0}}' "$ES_IMAGE_REF" 2>/dev/null || echo "$ES_DIGEST")
  local reuse_json=null
  if [ -n "$REUSE_DIR" ]; then
    # Identité des images : celle du manifeste repris, pas celle du magasin
    # docker de la station (purgé des étiquettes de campagne).
    if [ "$NEW_SURCH" = 1 ]; then
      surch_id=$(docker image inspect --format '{{.Id}}' "${SURCH_LOCAL_SOURCE:-$SURCH_IMAGE_REF}" 2>/dev/null || echo absent)
      surch_digest=$SURCH_DIGEST
    else
    surch_id=$(jq -r '.surch.id' "$REUSE_DIR/manifest.json")
    surch_digest=$(jq -r '.surch.digest' "$REUSE_DIR/manifest.json")
    fi
    es_id=$(jq -r '.es.id' "$REUSE_DIR/manifest.json")
    es_digest=$(jq -r '.es.digest' "$REUSE_DIR/manifest.json")
    backend_id=$(jq -r '.backend.id' "$REUSE_DIR/manifest.json")
    [ "$NEW_SURCH" = 1 ] || SURCH_REVISION_LABEL=$(jq -r '.surch.revisionLabel // ""' "$REUSE_DIR/manifest.json")
    reuse_json=$(jq -c --arg sha "$REUSE_MANIFEST_SHA" --argjson neuf "$NEW_SURCH" \
      --arg base "$S3_BASE_PREFIX" --arg prefix "$S3_PREFIX" \
      '{fromManifestSha256:$sha, fromGeneratedAt:.generatedAt,
        reused:(if $neuf == 1
                then ["images except surch (archives and images[] entries)","toolchain.tar.zst","image identity (es/backend id, digest)"]
                else ["images (archives and images[] entries)","toolchain.tar.zst","image identity (surch/es/backend id, digest, revisionLabel)"] end)}
       + (if $neuf == 1 then {newSurch:{previousTag:.surch.tag, previousDigest:.surch.pinnedDigest}} else {} end)
       + (if $base == "" then {} else {s3Layers:{prefix:$prefix, basePrefix:$base,
            rule:"objects unchanged since the reused manifest stay under basePrefix; new or changed ones (upload-delta.txt) go under prefix; the VM reads basePrefix/inputs then prefix/inputs over it, and checks every sha256 against this manifest"}} end)' \
      "$REUSE_DIR/manifest.json")
  fi
  # La liste des fichiers passe par un fichier, pas par un argument : plusieurs
  # centaines d'entrées dépassent la longueur d'argument tolérée par le système.
  files_json=$BENCH_CACHE/campaign-v1/files.json
  jq -s 'sort_by(.path)' "$ENTRIES" > "$files_json"
  jq -n \
    --slurpfile fj "$files_json" \
    --arg campaign campaign-v1 \
    --arg generatedAt "$(date -u +%FT%TZ)" \
    --arg matchidCommit "$(git -C "$MATCHID_SRC" rev-parse HEAD)" \
    --arg matchidBranch "$(git -C "$MATCHID_SRC" rev-parse --abbrev-ref HEAD)" \
    --arg benchSource "worktree packages/engine-bench" \
    --argjson h "$BUILD_H" --argjson i "$BUILD_I" --argjson j "$BUILD_J" --argjson draft "$H_DRAFT" \
    --arg runJVariant "${RUN_J_VARIANT:-j}" \
    --arg mBaseTag "${SURCH_BASELINE_TAG:-}" \
    --arg mBaseCommit "${SURCH_BASELINE_COMMIT:-}" \
    --arg mBaseDigest "${SURCH_BASELINE_DIGEST:-}" \
    --arg mBaseConfig "${SURCH_BASELINE_CONFIG:-}" \
    --arg mBaseRevision "${SURCH_BASELINE_REVISION_LABEL:-}" \
    --arg mS3Prefix "${S3_PREFIX:-}" \
    --argjson mBuildersOnly "${M_BUILDERS_ONLY:-0}" \
    --argjson mBuildSlots "${M_BUILD_SLOTS_JSON:-[]}" \
    --argjson mBuildSlotConfigs "$(if [ "$BUILD_J" = 1 ] && [ "${RUN_J_VARIANT:-j}" = m ]; then m_build_slot_configs_json; else echo '{}'; fi)" \
    --argjson mNeedsBaseline "$(if [ "$BUILD_J" = 1 ] && [ "${RUN_J_VARIANT:-j}" = m ] && m_needs_baseline_image; then echo true; else echo false; fi)" \
    --arg mCandConfig "${H_SURCH_CONFIG:-}" \
    --arg mCandLabel "${M_CAND_LABEL:-}" \
    --arg mBaseLabel "${M_BASE_LABEL:-}" \
    --arg mExpectedDocs "${M_EXPECTED_DOCS:-}" \
    --arg mDpInputPrefix "${M_DATAPREP_INPUT_PREFIX:-${S3_PREFIX:-campaign-v1-m}/dataprep-input}" \
    --argjson hMissing "$(printf '%s\n' "${H_MISSING[@]}" | jq -Rsc 'split("\n") | map(select(length > 0))')" \
    --arg surchImageCommit "$SURCH_IMAGE_COMMIT" \
    --arg surchHarnessCommit "$SURCH_HARNESS_COMMIT" \
    --arg surchTag "$SURCH_TAG" \
    --arg surchPinnedDigest "$SURCH_DIGEST" --arg surchRevision "${SURCH_REVISION_LABEL:-}" \
    --arg surchImage "$SURCH_IMAGE_REF" --arg surchId "$surch_id" --arg surchDigest "$surch_digest" \
    --arg esImage "$ES_IMAGE_REF" --arg esId "$es_id" --arg esDigest "$es_digest" \
    --arg backendImage "$BACKEND_IMAGE" --arg backendId "$backend_id" \
    --argjson payloadBytes "${PAYLOAD_BYTES:-0}" --arg payloadSha "${PAYLOAD_SHA:-}" \
    --arg corpusPath "corpus/deces-28M.ndjson.zst" --argjson corpusBytes "$CORPUS_BYTES" \
    --arg corpusSha "$CORPUS_SHA" --argjson corpusDocs "$CORPUS_DOCS" --arg corpusSource "$CORPUS" \
    --arg nodeVersion "${NODE_VERSION_RESOLVED:-$NODE_VERSION}" \
    --arg tsxVersion "${TSX_VERSION:-unknown}" \
    --arg s5cmdVersion "${S5CMD_VERSION:-unknown}" \
    --argjson files "$(cat "$files_json")" \
    --argjson images "$IMAGES_JSON" \
    --arg missingImages "${MISSING_IMAGES:-}" \
    --argjson surchEnv "$(manifest_surch_env)" \
    --arg mappingSha "$(sha "$BUNDLE/inputs/surch/tests/matchid_compat/deces/mapping_real.json")" \
    --argjson reuse "$reuse_json" \
    '{
      campaign: $campaign,
      generatedAt: $generatedAt,
      matchid: { commit: $matchidCommit, branch: $matchidBranch, benchSource: $benchSource },
      surch: { imageCommit: $surchImageCommit, harnessCommit: $surchHarnessCommit, tag: $surchTag,
               image: $surchImage, id: $surchId, digest: $surchDigest,
               pinnedDigest: $surchPinnedDigest,
               revisionLabel: (if $surchRevision == "" then null else $surchRevision end),
               env: $surchEnv },
      es: { image: $esImage, id: $esId, digest: $esDigest, heap: "2304m (MEM_LIMIT 4608m / 2, fair-ab.sh)" },
      backend: { image: $backendImage, id: $backendId },
      corpus: { path: $corpusPath, bytes: $corpusBytes, sha256: $corpusSha, docs: $corpusDocs, source: $corpusSource },
      mapping: { path: "surch/tests/matchid_compat/deces/mapping_real.json", sha256: $mappingSha },
      toolchain: { node: $nodeVersion, tsx: $tsxVersion, s5cmd: $s5cmdVersion },
      payload: { path: "toolchain.tar.zst", bytes: $payloadBytes, sha256: $payloadSha },
      images: $images,
      imagesMissing: (if $missingImages == "" then [] else ($missingImages | split(" ")) end),
      files: $files,
      totals: { files: ($files | length), bytes: ($files | map(.bytes) | add // 0) }
    } + (if $reuse == null then {} else {reuse: $reuse} end)
      + (if $h == 1 then {runH:{draft:($draft == 1), missing:$hMissing}} else {} end)
      + (if $i == 1 then {runI:{draft:false, missing:[]}} else {} end)
      + (if $j == 1 then {runJ:{draft:false, missing:[]}} else {} end)
      + (if $j == 1 and $runJVariant == "m" then {runM:{
          s3Prefix:$mS3Prefix,
          buildersOnly:($mBuildersOnly == 1),
          buildSlots:$mBuildSlots,
          buildSlotConfigs:$mBuildSlotConfigs,
          dataprepInputPrefix:$mDpInputPrefix,
          expectedDocs:(if $mExpectedDocs == "" then null else ($mExpectedDocs | tonumber) end),
          candidateTag:$surchTag, candidateCommit:$surchImageCommit, candidateDigest:$surchPinnedDigest,
          candidateConfig:(if $mCandConfig == "" or $mCandConfig == "auto" then null else $mCandConfig end),
          candidateRevision:(if $surchRevision == "" then null else $surchRevision end),
          candidateLabel:(if $mCandLabel == "" then null else $mCandLabel end),
          baselineTag:(if $mNeedsBaseline then $mBaseTag else null end),
          baselineCommit:(if $mNeedsBaseline then $mBaseCommit else null end),
          baselineDigest:(if $mNeedsBaseline then $mBaseDigest else null end),
          baselineConfig:(if $mNeedsBaseline then $mBaseConfig else null end),
          baselineRevision:(if $mNeedsBaseline and $mBaseRevision != "" then $mBaseRevision else null end),
          baselineLabel:(if $mNeedsBaseline and $mBaseLabel != "" then $mBaseLabel else null end)
        }} else {} end)' > "$BUNDLE/manifest.json"
  if [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ]; then
    jq --slurpfile prev "$REUSE_DIR/manifest.json" --argjson is_i "$BUILD_I" --argjson is_j "$BUILD_J" --arg basePrefix "$S3_BASE_PREFIX" '
      ($prev[0].files | map({key:.path,value:.sha256}) | from_entries) as $base
      | (.files | map(.path) | map({key:.,value:true}) | from_entries) as $present
      | (if ($basePrefix != "" and $prev[0].reuse.s3Layers.basePrefix == $basePrefix)
         then (($prev[0].runJ.overlay_inputs // $prev[0].runI.overlay_inputs // $prev[0].runH.overlay_inputs // []) | map(select($present[.])))
         else [] end) as $carried
      | ([.files[] | select($base[.path] != .sha256) | .path] + $carried | unique | sort) as $delta
      | (if $is_j == 1 then .runJ.overlay_inputs = $delta elif $is_i == 1 then .runI.overlay_inputs = $delta else .runH.overlay_inputs = $delta end)
      | .reuse.reused |= map(select(. != "toolchain.tar.zst"))
      | .reuse.s3Layers.rule = (if $is_j == 1 then "Run J fetches each pinned input from its declared base or overlay layer." elif $is_i == 1 then "Run I fetches each pinned input from its declared base or overlay layer." else "Run H fetches each pinned input from its declared base or overlay layer." end)
    ' "$BUNDLE/manifest.json" > "$BUNDLE/manifest.json.part"
    mv "$BUNDLE/manifest.json.part" "$BUNDLE/manifest.json"
    assert_overlay_inputs "$BUNDLE/manifest.json" "$REUSE_DIR/manifest.json" "$S3_BASE_PREFIX" "$BUNDLE/inputs"
  fi
  chmod 644 "$BUNDLE/manifest.json"
  jq -r '"manifeste : \(.totals.files) fichiers, \(.totals.bytes) octets, \(.images | map(select(.missing != true)) | length) image(s), corpus \(.corpus.sha256)"' \
    "$BUNDLE/manifest.json" >&2
}

assert_overlay_inputs() {
  local manifest=${1:?} prev_manifest=${2:?} base_prefix=${3-} inputs_dir=${4-}
  jq -e --slurpfile prev "$prev_manifest" --arg basePrefix "$base_prefix" '
    ($prev[0].files | map({(.path): .sha256}) | add // {}) as $old
    | (.files | map({(.path): .sha256}) | add // {}) as $cur
    | (.files | map({(.path): true}) | add // {}) as $present
    | ([.files[] | select($old[.path] != .sha256) | .path]) as $changed
    | (if ($basePrefix != "" and $prev[0].reuse.s3Layers.basePrefix == $basePrefix)
       then (($prev[0].runJ.overlay_inputs // $prev[0].runI.overlay_inputs // $prev[0].runH.overlay_inputs // []) | map(select($present[.])))
       else [] end) as $carried
    | (($changed + $carried) | unique | sort) as $expected
    | (.runJ.overlay_inputs // .runI.overlay_inputs // .runH.overlay_inputs // []) as $raw
    | ($raw | unique | sort) as $actual
    | ($actual == ($raw | sort))
      and ($actual == $expected)
      and all($actual[]; $present[.] == true and ($cur[.] | type == "string") and ($cur[.] | length == 64))
  ' "$manifest" >/dev/null \
    || die "overlay_inputs incohérent avec changed ∪ carried (ou doublon/entrée absente de files[])"
  if [ -n "$inputs_dir" ]; then
    local p exp_sha got_sha
    while IFS=$'\t' read -r p exp_sha; do
      [ -n "$p" ] || continue
      [ -f "$inputs_dir/$p" ] || die "overlay_inputs référence un fichier absent : $p"
      got_sha=$(sha256sum "$inputs_dir/$p" | awk '{print $1}')
      [ "$got_sha" = "$exp_sha" ] || die "overlay_inputs empreinte divergente pour $p"
    done < <(jq -r '
      (.files | map({(.path): .sha256}) | add // {}) as $cur
      | (.runJ.overlay_inputs // .runI.overlay_inputs // .runH.overlay_inputs // [])[]
      | [., $cur[.]] | @tsv
    ' "$manifest")
  fi
}

# ---- 10. poussée S3 (facultative) ------------------------------------------
write_upload_delta() {
  # --reuse : seuls les objets NOUVEAUX ou CHANGÉS par rapport au manifeste
  # repris partent au bucket (le reste y est déjà, mêmes octets). Une ligne par
  # objet, clé relative à $S3_PREFIX/ ; le manifeste en dernier (la VM le lit
  # d'abord : il ne doit annoncer que des objets déjà poussés).
  local delta=$BUNDLE/upload-delta.txt gone
  if [ "$BUILD_H" = 1 ] || [ "$BUILD_I" = 1 ] || [ "$BUILD_J" = 1 ]; then
    assert_overlay_inputs "$BUNDLE/manifest.json" "$REUSE_DIR/manifest.json" "$S3_BASE_PREFIX" "$BUNDLE/inputs"
    jq -r '(.runJ.overlay_inputs // .runI.overlay_inputs // .runH.overlay_inputs // [])[] | "inputs/" + .' \
      "$BUNDLE/manifest.json" > "$delta" || die "liste des objets à pousser impossible"
  else
    jq -r --slurpfile prev "$REUSE_DIR/manifest.json" '
        ($prev[0].files | map({(.path): .sha256}) | add) as $old
        | .files[] | select($old[.path] != .sha256) | "inputs/" + .path' \
      "$BUNDLE/manifest.json" > "$delta" || die "liste des objets à pousser impossible"
  fi
  jq -e --slurpfile prev "$REUSE_DIR/manifest.json" '.payload.sha256 != $prev[0].payload.sha256' "$BUNDLE/manifest.json" >/dev/null \
    && printf 'toolchain.tar.zst\n' >> "$delta"
  jq -e --slurpfile prev "$REUSE_DIR/manifest.json" '.corpus.sha256 != $prev[0].corpus.sha256' "$BUNDLE/manifest.json" >/dev/null \
    && printf 'corpus/deces-28M.ndjson.zst\n' >> "$delta"
  if [ "$H_DRAFT" = 0 ]; then
    printf 'manifest.json\n' >> "$delta"
  else
    mv "$delta" "$BUNDLE/draft-delta.txt"
    return 0
  fi
  gone=$(jq -r --slurpfile prev "$REUSE_DIR/manifest.json" '
      (.files | map(.path)) as $now | $prev[0].files[] | select(.path as $p | $now | index($p) | not) | .path' \
    "$BUNDLE/manifest.json")
  [ -z "$gone" ] || log "ATTENTION objets du manifeste repris absents du nouveau (à retirer du bucket) : $(printf '%s' "$gone" | tr '\n' ' ')"
  log "objets à pousser (--reuse) : $(wc -l < "$delta") sous s3://…/$S3_PREFIX/ — $delta"
  [ -z "$S3_BASE_PREFIX" ] || log "objets repris : restent sous s3://…/$S3_BASE_PREFIX/ (user-data : S3_BASE_PREFIX, TOOLCHAIN_KEY, CORPUS_KEY)"
}

upload() {
  if [ -n "$REUSE_DIR" ]; then
    write_upload_delta
    if [ "$H_DRAFT" = 1 ]; then
      UPLOAD_STATUS="Run H draft: local review only"
      return 0
    fi
    log "poussée S3 : sautée (--reuse) — pousser seulement les objets de upload-delta.txt"
    UPLOAD_STATUS="not pushed (--reuse): push the objects listed in upload-delta.txt, manifest.json last"
    return 0
  fi
  if [ "$UPLOAD" != "1" ]; then
    log "poussée S3 : sautée (--no-upload)"
    return 0
  fi
  if [ -z "${S3_ENV_FILE:-}" ] && [ -s /etc/bench/s3.env ]; then
    S3_ENV_FILE=/etc/bench/s3.env
  fi
  if [ -z "${S3_ENV_FILE:-}" ]; then
    log "poussée S3 : sautée (aucun secret S3 fourni ; B13 pas encore livré)"
    UPLOAD_STATUS="unverified: no bucket (B13 pending)"
    return 0
  fi
  # shellcheck disable=SC1090
  . "$S3_ENV_FILE"
  : "${BENCH_S3_ACCESS_KEY:?nom absent du secret : BENCH_S3_ACCESS_KEY}"
  : "${BENCH_S3_SECRET_KEY:?nom absent du secret : BENCH_S3_SECRET_KEY}"
  : "${BENCH_S3_BUCKET:?nom absent du secret : BENCH_S3_BUCKET}"
  export AWS_ACCESS_KEY_ID=$BENCH_S3_ACCESS_KEY AWS_SECRET_ACCESS_KEY=$BENCH_S3_SECRET_KEY
  export AWS_REGION=$S3_REGION AWS_DEFAULT_REGION=$S3_REGION
  # W1-12 : le binaire du bundle n'existe plus à ce stade (`collect_toolchain`
  # supprime `inputs/toolchain/` pour ne pas pousser deux fois la même charge
  # utile) : le s5cmd de la station de travail est le seul disponible.
  local s5cmd
  s5cmd=$(command -v s5cmd || true)
  [ -n "$s5cmd" ] || die "s5cmd absent du PATH de la station (il est nécessaire à la poussée)"
  log "poussée S3 : s3://$BENCH_S3_BUCKET/$S3_PREFIX/ (s5cmd $s5cmd)"
  timeout 900 "$s5cmd" --endpoint-url "$S3_ENDPOINT" cp "$BUNDLE/manifest.json" "s3://$BENCH_S3_BUCKET/$S3_PREFIX/manifest.json"
  # W1-01 : pas de `--recursive` (drapeau inexistant chez s5cmd ; un joker de
  # source est déjà récursif). Cette ligne était la seconde occurrence du bug
  # qui empêchait aussi le démarrage de la VM.
  timeout 3600 "$s5cmd" --endpoint-url "$S3_ENDPOINT" cp "$BUNDLE/inputs/*" "s3://$BENCH_S3_BUCKET/$S3_PREFIX/inputs/" >/dev/null
  # L'outillage n'est plus livré dans le user-data : la VM le télécharge ici,
  # par curl sigv4, puis vérifie l'empreinte du user-data (revue R4).
  if [ -s "$BUNDLE/toolchain.tar.zst" ]; then
    timeout 1800 "$s5cmd" --endpoint-url "$S3_ENDPOINT" cp "$BUNDLE/toolchain.tar.zst" \
      "s3://$BENCH_S3_BUCKET/$S3_PREFIX/toolchain.tar.zst" >/dev/null
  fi
  timeout 3600 "$s5cmd" --endpoint-url "$S3_ENDPOINT" cp "$CORPUS" "s3://$BENCH_S3_BUCKET/$S3_PREFIX/corpus/deces-28M.ndjson.zst"
  # Le plan exige `s5cmd ls` de mêmes tailles que les locales : on compare le
  # total d'octets du préfixe inputs/ et l'objet manifeste, objet par objet
  # serait 60 requêtes pour la même information. L'outillage est comparé seul.
  # Taille = avant-dernière colonne de `s5cmd ls` (date, heure, [classe], taille,
  # clé) : `-s` est `--storage-class` en v2.2.2, pas la taille (bundle 16).
  local s5="$s5cmd --endpoint-url $S3_ENDPOINT"
  local local_bytes remote_bytes manifest_bytes manifest_remote payload_bytes payload_remote
  local_bytes=$(find "$BUNDLE/inputs" -type f -printf '%s\n' | awk '{s+=$1} END{print s+0}')
  remote_bytes=$(timeout 300 $s5 ls "s3://$BENCH_S3_BUCKET/$S3_PREFIX/inputs/*" | awk '{s+=$(NF-1)} END{print s+0}')
  manifest_bytes=$(stat -c %s "$BUNDLE/manifest.json")
  manifest_remote=$(timeout 120 $s5 ls "s3://$BENCH_S3_BUCKET/$S3_PREFIX/manifest.json" | awk 'NR==1{print $(NF-1)}')
  payload_bytes=0
  payload_remote=0
  if [ -s "$BUNDLE/toolchain.tar.zst" ]; then
    payload_bytes=$(stat -c %s "$BUNDLE/toolchain.tar.zst")
    payload_remote=$(timeout 120 $s5 ls "s3://$BENCH_S3_BUCKET/$S3_PREFIX/toolchain.tar.zst" | awk 'NR==1{print $(NF-1)}')
  fi
  if [ "$local_bytes" != "$remote_bytes" ] || [ "$manifest_bytes" != "$manifest_remote" ] \
     || [ "$payload_bytes" != "$payload_remote" ]; then
    UPLOAD_STATUS="MISMATCH local $local_bytes/$manifest_bytes/$payload_bytes, distant $remote_bytes/$manifest_remote/$payload_remote"
    log "poussée S3 : ECART de tailles — ${UPLOAD_STATUS}"
    return 1
  fi
  UPLOAD_STATUS="pushed and size-checked (inputs $remote_bytes octets, manifeste $manifest_remote octets, outillage $payload_remote octets)"
  log "poussée S3 : ${UPLOAD_STATUS}"
}

# ---- 10bis. user-data des VM (revue W1-21) ---------------------------------
# run C (--base-prefix) : préfixe où la VM trouve l'outillage et le corpus. Repris
# à l'identique du bundle de --reuse = préfixe de base ; changés = S3_PREFIX
# (ils sont alors dans upload-delta.txt). Même règle que write_upload_delta.
layer_of_payload() {
  if jq -e --slurpfile prev "$REUSE_DIR/manifest.json" '.payload.sha256 == $prev[0].payload.sha256' "$BUNDLE/manifest.json" >/dev/null 2>&1; then
    printf '%s\n' "$S3_BASE_PREFIX"
  else
    printf '%s\n' "$S3_PREFIX"
  fi
}
layer_of_corpus() {
  if jq -e --slurpfile prev "$REUSE_DIR/manifest.json" '.corpus.sha256 == $prev[0].corpus.sha256' "$BUNDLE/manifest.json" >/dev/null 2>&1; then
    printf '%s\n' "$S3_BASE_PREFIX"
  else
    printf '%s\n' "$S3_PREFIX"
  fi
}

write_user_data() {
  # Le contrat du user-data n'était écrit nulle part : rien ne disait si
  # `VM_ROLE` & co. étaient exportés, alors que `stop.sh` et `pack.sh` en
  # dépendent (W1-03). Ce fichier EST le user-data : les exports d'abord, puis
  # le corps de bootstrap.sh. Son sha256 part dans la requête k8s et le ledger.
  local role body manifest_sha run_max first=
  [ -s "$BUNDLE/manifest.json" ] || die "manifeste absent : user-data impossible à écrire"
  manifest_sha=$(sha "$BUNDLE/manifest.json")
  for role in a b c d e g h i j; do
    if ! roles_intersect "$USER_DATA_ROLES" "$role"; then
      # bundle 17 : la VM A est terminée, son user-data n'est pas régénéré. Il
      # est repris tel quel (octets et sha256 inchangés) : il épingle le
      # manifeste du bundle repris, donc une VM A lancée avec lui s'arrêterait
      # à l'étape inputs (empreinte du manifeste différente), sans mesurer.
      if [ "$BUILD_H" = 0 ] && [ "$BUILD_I" = 0 ] && [ "$BUILD_J" = 0 ] && [ -n "$REUSE_DIR" ] && [ -s "$REUSE_DIR/user-data-$role.sh" ]; then
        cp -p "$REUSE_DIR/user-data-$role.sh" "$BUNDLE/user-data-$role.sh"
        [ -s "$REUSE_DIR/user-data-$role.sh.sha256" ] && cp -p "$REUSE_DIR/user-data-$role.sh.sha256" "$BUNDLE/user-data-$role.sh.sha256"
        log "user-data $role : repris tel quel de $REUSE_DIR (sha256 $(sha "$BUNDLE/user-data-$role.sh"), épingle le manifeste repris)"
      else
        log "user-data $role : non écrit (--user-data=$USER_DATA_ROLES)"
      fi
      continue
    fi
    first=${first:-$role}
    case "$role" in a) run_max=25200 ;; b) run_max=27000 ;; c) run_max=$RUN_MAX_C ;; d) run_max=$RUN_MAX_D ;; e) run_max=$RUN_MAX_E ;; g) run_max=$RUN_MAX_G ;; h) run_max=$RUN_MAX_H ;; i) run_max=$RUN_MAX_I ;; j) if [ "${RUN_J_VARIANT:-j}" = m ]; then run_max=$RUN_MAX_M; else run_max=$RUN_MAX_J; fi ;; esac
    body=$BUNDLE/user-data-$role.sh
    {
      printf '#!/usr/bin/env bash\n'
      printf '# user-data de la VM %s — campaign v1, généré par bundle.sh le %s\n' "$role" "$(date -u +%FT%TZ)"
      printf '# Les variables sont EXPORTÉES : bootstrap.sh, run-%s.sh, pack.sh et stop.sh en dépendent.\n' "$role"
      printf '# Aucune valeur de secret ici : /etc/bench/s3.env est livré séparément (mode 600).\n'
      if [ "$H_DRAFT" = 1 ]; then
        printf '%s\n' 'if [ "${1:-}" != --dry-run ] || [ "$#" -ne 1 ]; then' \
          '  printf "%s\n" "Run H draft: local dry-run only" >&2' '  exit 2' 'fi'
      fi
      printf 'export VM_ROLE=%s\n' "$role"
      printf 'export MANIFEST_SHA256=%s\n' "$manifest_sha"
      printf 'export TOOLCHAIN_SHA256=%s\n' "${PAYLOAD_SHA:-}"
      printf 'export S3_PREFIX=%s\n' "$S3_PREFIX"
      if [ -n "$S3_BASE_PREFIX" ]; then
        # run C : objets repris sous le préfixe de base (jamais réécrits) ; les
        # objets nouveaux ou changés sous S3_PREFIX (upload-delta.txt).
        printf 'export S3_BASE_PREFIX=%s\n' "$S3_BASE_PREFIX"
        printf 'export TOOLCHAIN_KEY=%s/toolchain.tar.zst\n' "$(layer_of_payload)"
        printf 'export CORPUS_KEY=%s/corpus/deces-28M.ndjson.zst\n' "$(layer_of_corpus)"
      fi
      printf 'export S3_ENDPOINT=%s\n' "$S3_ENDPOINT"
      printf 'export S3_REGION=%s\n' "$S3_REGION"
      printf 'export RUN_MAX_S=%s\n' "$run_max"
      if [ "$role" = g ]; then
        local setting
        for setting in G_ENVELOPES G_ES_ENVELOPES G_SURCH_ENVELOPES G_TIMEOUT_MS G_BUDGET_S G_IDLE_S G_PACK_RESERVE_S; do
          if [ -n "${!setting:-}" ]; then printf 'export %s=%q\n' "$setting" "${!setting}"; fi
        done
      fi
      if [ "$role" = h ] || [ "$role" = i ] || [ "$role" = j ]; then
        if [ "$role" = j ] && [ "${RUN_J_VARIANT:-j}" = m ]; then
          printf '# --- run-m-start ---\n'
          printf '# Key is NEVER embedded here; push replay.key to the 0700 tmpfs drop dir logged by REPLAY_KEY_WAITING.\n'
          printf 'export RUN_J_VARIANT=m\n'
          printf 'export REPLAY_PACK_KEY=%q\n' "$REPLAY_PACK_KEY"
          if [ -n "$REPLAY_PACK_SHA256" ]; then printf 'export REPLAY_PACK_SHA256=%q\n' "$REPLAY_PACK_SHA256"; fi
          printf 'export REPLAY_WORKLOADS=%q\n' "$REPLAY_WORKLOADS"
          if [ -n "${REPLAY_KEY_WAIT_S:-}" ]; then printf 'export REPLAY_KEY_WAIT_S=%q\n' "$REPLAY_KEY_WAIT_S"; fi
          printf 'export SURCH_IMAGE_COMMIT=%q\n' "$SURCH_IMAGE_COMMIT"
          printf 'export SURCH_DIGEST=%q\n' "$SURCH_DIGEST"
          if [ -n "${M_CAND_LABEL:-}" ]; then printf 'export M_CAND_LABEL=%q\n' "$M_CAND_LABEL"; fi
          if [ -n "${M_BASE_LABEL:-}" ]; then printf 'export M_BASE_LABEL=%q\n' "$M_BASE_LABEL"; fi
          printf 'export SURCH_BASELINE_IMAGE=%q\n' "$SURCH_BASELINE_TAG"
          printf 'export SURCH_BASELINE_COMMIT=%q\n' "$SURCH_BASELINE_COMMIT"
          printf 'export SURCH_BASELINE_DIGEST=%q\n' "$SURCH_BASELINE_DIGEST"
          printf 'export SURCH_BASELINE_CONFIG=%q\n' "$SURCH_BASELINE_CONFIG"
          printf '# --- run-m-end ---\n'
        fi
        if [ "$role" = j ] && [ "${RUN_J_VARIANT:-j}" = r ]; then
          # Essai RECHERCHES : jambes P1 seules (cap de service réaliste),
          # repos court, budgets bornés pour tenir l'enveloppe externe 1 h 30.
          printf '# --- essai-recherches-start ---\n'
          printf 'export RUN_J_VARIANT=r\n'
          printf 'export SURCH_IMAGE_COMMIT=%q\n' "$SURCH_IMAGE_COMMIT"
          printf 'export SURCH_DIGEST=%q\n' "$SURCH_DIGEST"
          printf 'export G_ES_ENVELOPES=%q\n' "$RECHERCHES_G_ES_ENVELOPES"
          printf 'export G_SURCH_ENVELOPES=%q\n' "$RECHERCHES_G_SURCH_ENVELOPES"
          printf 'export G_IDLE_S=%q\n' "$RECHERCHES_G_IDLE_S"
          printf 'export J_INGEST_TIMEOUT_S=%q\n' "$RECHERCHES_INGEST_TIMEOUT_S"
          printf 'export J_PARITY_BUDGET_S=%q\n' "$RECHERCHES_PARITY_BUDGET_S"
          printf 'export EXPECT_COUNT=%q\n' "$RECHERCHES_EXPECT_COUNT"
          printf '# --- essai-recherches-end ---\n'
        fi
        printf '\nwrite_h_verifier() {\nbase64 -d <<\x27VERIFIER\x27 | zstd -dqc\n'
        zstd -qc "$B/manifest-verify.mjs" | base64
        printf 'VERIFIER\n}\n'
      fi
      printf '\n# ---- corps de bootstrap.sh ----\n'
      sed '1{/^#!/d}' "$B/bootstrap.sh"
    } > "$body.part" || die "écriture de $body impossible"
    check_user_data_no_key "$body.part" || die "matériel de clé interdit dans $body"
    mv "$body.part" "$body"
    chmod 644 "$body"
    sha "$body" > "$body.sha256"
    log "user-data $role : $body ($(stat -c %s "$body") octets, sha256 $(sha "$body"))"
  done
  [ -n "${PAYLOAD_SHA:-}" ] || log "AVERTISSEMENT TOOLCHAIN_SHA256 vide (--skip-toolchain) : user-data incomplet pour une vraie VM"
  if [ "$BUILD_J" = 1 ] && [ "${RUN_J_VARIANT:-j}" = m ]; then
    write_m_fleet_user_data "$manifest_sha"
  fi
  # Contrôle immédiat : le user-data régénéré doit au moins se décrire.
  BENCH_ROOT=$BENCH_CACHE/campaign-v1/userdata-dry VM_ROLE=$first bash "$BUNDLE/user-data-$first.sh" --dry-run >/dev/null \
    || die "user-data-$first.sh ne passe pas --dry-run"
  log "user-data : user-data-$first.sh contrôlé par --dry-run (BENCH_ROOT jetable)"
}

write_m_fleet_user_data() {
  local manifest_sha=$1
  local slot stage flavor disk_gb role_mode engine snap_subdir needs_corpus engine_filter source sync_barrier workloads run_max
  local boot_margin_s pack_reserve_s restore_s barrier_s workload_s margin_s usable_s required_replay_s required_total_s surplus_s
  local body
  m_fleet_budget_check
  while IFS='|' read -r slot stage flavor disk_gb role_mode engine snap_subdir needs_corpus engine_filter source sync_barrier workloads run_max; do
    [ -n "$slot" ] || continue
    IFS='|' read -r boot_margin_s pack_reserve_s restore_s barrier_s workload_s margin_s usable_s required_replay_s required_total_s surplus_s \
      < <(m_fleet_slot_budget "$role_mode" "$workloads" "$sync_barrier" "$run_max" "$slot")
    body=$BUNDLE/user-data-$slot.sh
    {
      printf '#!/usr/bin/env bash\n'
      printf '# user-data de la VM %s (stage %s, %s, %s GB sbs_5k) — campaign v1, généré par bundle.sh le %s\n' \
        "$slot" "$stage" "$flavor" "$disk_gb" "$(date -u +%FT%TZ)"
      printf '# Aucune valeur de secret ici : /etc/bench/s3.env est livré séparément (mode 600).\n'
      printf 'export VM_ROLE=j\n'
      printf 'export VM_SLOT=%s\n' "$slot"
      printf 'export VM_NEEDS_CORPUS_ZST=%s\n' "$needs_corpus"
      printf 'export VM_ENGINE_FILTER=%s\n' "$engine_filter"
      printf 'export MANIFEST_SHA256=%s\n' "$manifest_sha"
      printf 'export TOOLCHAIN_SHA256=%s\n' "${PAYLOAD_SHA:-}"
      printf 'export S3_PREFIX=%s\n' "$S3_PREFIX"
      if [ -n "$S3_BASE_PREFIX" ]; then
        printf 'export S3_BASE_PREFIX=%s\n' "$S3_BASE_PREFIX"
        printf 'export TOOLCHAIN_KEY=%s/toolchain.tar.zst\n' "$(layer_of_payload)"
        printf 'export CORPUS_KEY=%s/corpus/deces-28M.ndjson.zst\n' "$(layer_of_corpus)"
      fi
      printf 'export S3_ENDPOINT=%s\n' "$S3_ENDPOINT"
      printf 'export S3_REGION=%s\n' "$S3_REGION"
      printf 'export RUN_MAX_S=%s\n' "$run_max"
      printf '# --- run-m-start ---\n'
      printf '# Key is NEVER embedded here; push replay.key to the 0700 tmpfs drop dir logged by REPLAY_KEY_WAITING.\n'
      printf 'export RUN_J_VARIANT=m\n'
      printf 'export C_BOOT_MARGIN_S=%s\n' "$boot_margin_s"
      printf 'export J_PACK_RESERVE_S=%s\n' "$pack_reserve_s"
      printf 'export M_SLOT=%q\n' "$slot"
      printf 'export M_ROLE_MODE=%q\n' "$role_mode"
      printf 'export M_ENGINE=%q\n' "$engine"
      printf 'export M_SOURCE=%q\n' "$source"
      printf 'export M_SYNC_BARRIER=%q\n' "$sync_barrier"
      if [ -n "$snap_subdir" ]; then printf 'export M_SNAP_SUBDIR=%q\n' "$snap_subdir"; fi
      if [ "$role_mode" = build ]; then
        local _dp_es_t _dp_rec_t _dp_rec_q _dp_slot_lbl _dp_timeout_s
        IFS='|' read -r _dp_es_t _dp_rec_t _dp_rec_q _dp_slot_lbl _dp_timeout_s < <(m_build_slot_dataprep_config "$slot")
        printf 'export M_BUILD_METHOD=%q\n' "${M_BUILD_METHOD:-dataprep}"
        printf 'export M_DATAPREP_BACKEND_IMAGE=%q\n' "${M_DATAPREP_BACKEND_IMAGE:-${DATAPREP_BACKEND_IMAGE:-matchid/matchid-backend:0.4.0-300ef7}}"
        printf 'export M_DATAPREP_CHUNK_SIZE=%q\n' "${M_DATAPREP_CHUNK_SIZE:-75000}"
        printf 'export M_DATAPREP_ES_THREADS=%q\n' "$_dp_es_t"
        printf 'export M_DATAPREP_RECIPE_THREADS=%q\n' "$_dp_rec_t"
        printf 'export M_DATAPREP_RECIPE_QUEUE=%q\n' "$_dp_rec_q"
        printf 'export M_DATAPREP_ES_CHUNK=%q\n' "${M_DATAPREP_ES_CHUNK:-500}"
        printf 'export M_DATAPREP_ES_MAX_TRIES=%q\n' "${M_DATAPREP_ES_MAX_TRIES:-3}"
        printf 'export M_DATAPREP_ES_PRELOAD=%q\n' "${M_DATAPREP_ES_PRELOAD:-[]}"
        printf 'export M_DATAPREP_ES_MEM=%q\n' "${M_DATAPREP_ES_MEM:-62000m}"
        printf 'export M_DATAPREP_RECIPE=%q\n' "${M_DATAPREP_RECIPE:-deces_dataprep}"
        printf 'export M_DATAPREP_CONNECTOR=%q\n' "${M_DATAPREP_CONNECTOR:-upload}"
        printf 'export M_DATAPREP_INPUT_PREFIX=%q\n' "${M_DATAPREP_INPUT_PREFIX:-$S3_PREFIX/dataprep-input}"
        printf 'export M_DATAPREP_BUCKET=%q\n' "${M_DATAPREP_BUCKET:-}"
        if [ -n "$_dp_slot_lbl" ]; then printf 'export M_SLOT_LABEL=%q\n' "$_dp_slot_lbl"; fi
        if [ -n "${M_EXPECTED_DOCS:-}" ]; then printf 'export M_EXPECTED_DOCS=%q\n' "$M_EXPECTED_DOCS"; fi
        if [ -n "$_dp_timeout_s" ]; then printf 'export M_DATAPREP_TIMEOUT_S=%q\n' "$_dp_timeout_s"; fi
      fi
      if [ "$role_mode" != build ]; then
        printf 'export REPLAY_PACK_KEY=%q\n' "$REPLAY_PACK_KEY"
        if [ -n "$REPLAY_PACK_SHA256" ]; then printf 'export REPLAY_PACK_SHA256=%q\n' "$REPLAY_PACK_SHA256"; fi
        printf 'export REPLAY_WORKLOADS=%q\n' "$workloads"
        if [ "$role_mode" = g1 ]; then
          printf 'export M_G1_RESTORE_S=%s\n' "$restore_s"
          printf 'export M_R1B_S=%s\n' "${M_R1B_S:-630}"
          printf 'export M_ABBA_S=%s\n' "${M_ABBA_S:-300}"
        else
          printf 'export M_SERVE_RESTORE_S=%s\n' "$restore_s"
          printf 'export M_WARMUP_S=%s\n' "${M_WARMUP_S:-60}"
          printf 'export M_S1_S=%s\n' "${M_S1_S:-300}"
          printf 'export M_S2_S=%s\n' "${M_S2_S:-600}"
        fi
        if [ -n "${REPLAY_KEY_WAIT_S:-}" ]; then printf 'export REPLAY_KEY_WAIT_S=%q\n' "$REPLAY_KEY_WAIT_S"; fi
      fi
      printf 'export SURCH_IMAGE_COMMIT=%q\n' "$SURCH_IMAGE_COMMIT"
      printf 'export SURCH_DIGEST=%q\n' "$SURCH_DIGEST"
      if [ -n "${M_CAND_LABEL:-}" ]; then printf 'export M_CAND_LABEL=%q\n' "$M_CAND_LABEL"; fi
      if [ -n "${M_BASE_LABEL:-}" ]; then printf 'export M_BASE_LABEL=%q\n' "$M_BASE_LABEL"; fi
      if m_needs_baseline_image; then
        printf 'export SURCH_BASELINE_IMAGE=%q\n' "$SURCH_BASELINE_TAG"
        printf 'export SURCH_BASELINE_COMMIT=%q\n' "$SURCH_BASELINE_COMMIT"
        printf 'export SURCH_BASELINE_DIGEST=%q\n' "$SURCH_BASELINE_DIGEST"
        printf 'export SURCH_BASELINE_CONFIG=%q\n' "$SURCH_BASELINE_CONFIG"
      fi
      printf '# --- run-m-end ---\n'
      printf '\nwrite_h_verifier() {\nbase64 -d <<\x27VERIFIER\x27 | zstd -dqc\n'
      zstd -qc "$B/manifest-verify.mjs" | base64
      printf 'VERIFIER\n}\n'
      printf '\n# ---- corps de bootstrap.sh ----\n'
      sed '1{/^#!/d}' "$B/bootstrap.sh"
    } > "$body.part" || die "écriture de $body impossible"
    check_user_data_no_key "$body.part" || die "matériel de clé interdit dans $body"
    mv "$body.part" "$body"
    chmod 644 "$body"
    sha "$body" > "$body.sha256"
    BENCH_ROOT=$BENCH_CACHE/campaign-v1/userdata-dry-"$slot" VM_ROLE=j VM_SLOT="$slot" \
      bash "$body" --dry-run >/dev/null || die "user-data-$slot.sh ne passe pas --dry-run"
    log "user-data $slot : $body ($(stat -c %s "$body") octets, sha256 $(sha "$body"))"
  done < <(m_fleet_slot_specs)
}

# Garde-fou : chaque slot doit sélectionner ses images AVANT toute VM payante.
# La sélection n'est pas recopiée ici : on exécute le user-data du slot
# (--image-select), donc `image_select`/`image_filter_jq` de bootstrap.sh avec
# exactement le VM_ENGINE_FILTER livré à la VM.
m_fleet_image_guard() {
  local manifest=$BUNDLE/manifest.json
  local slot stage flavor disk_gb role_mode engine snap_subdir needs_corpus engine_filter source sync_barrier workloads run_max
  local selected tags surch_tag base_tag es_tag want
  local -a required
  surch_tag=$(jq -r '.surch.tag // ""' "$manifest")
  base_tag=$(jq -r '.runM.baselineTag // ""' "$manifest")
  es_tag=$(jq -r '.es.tag // "campaign-v1/es:8.6.1"' "$manifest")
  while IFS='|' read -r slot stage flavor disk_gb role_mode engine snap_subdir needs_corpus engine_filter source sync_barrier workloads run_max; do
    [ -n "$slot" ] || continue
    selected=$(bash "$BUNDLE/user-data-$slot.sh" --image-select="$manifest") \
      || die "slot $slot : le manifeste ne donne aucune image (engine_filter=$engine_filter, rôle j) — la VM s'arrêterait à l'étape images (W1-11)"
    tags=$(cut -f1 <<< "$selected")
    # Images sans lesquelles le slot ne peut pas tourner. alpine:3 : chown du
    # volume surch, lancé avec --pull=never.
    case "$engine" in
      es) required=("$es_tag") ;;
      surch-baseline) required=("$base_tag" alpine:3) ;;
      all) required=("$es_tag" "$surch_tag" "$base_tag" alpine:3) ;;
      *) required=("$surch_tag" alpine:3) ;;
    esac
    for want in "${required[@]}"; do
      [ -n "$want" ] && grep -qxF -- "$want" <<< "$tags" \
        || die "slot $slot : image requise '${want:-<étiquette vide>}' non sélectionnée (moteur=$engine, engine_filter=$engine_filter) : absente du manifeste, sans le rôle j, ou écartée par le filtre"
    done
    # Non bloquant : run-j.sh tire cette image de Docker Hub si elle manque.
    if [ "$role_mode" = build ] && [ "${M_BUILD_METHOD:-dataprep}" = dataprep ] \
       && ! grep -qxF -- "$DATAPREP_BACKEND_IMAGE" <<< "$tags"; then
      log "AVERTISSEMENT slot $slot : aucune image j-dataprep au manifeste, la VM tirera $DATAPREP_BACKEND_IMAGE de Docker Hub"
    fi
    log "images du slot $slot (filtre=$engine_filter) : $(tr '\n' ' ' <<< "$tags")"
  done < <(m_fleet_slot_specs)
}

write_m_fleet_collector() {
  local ndjson=$BENCH_CACHE/campaign-v1/m-fleet-slots.jsonl
  local slot stage flavor disk_gb role_mode engine snap_subdir needs_corpus engine_filter source sync_barrier workloads run_max ud_sha
  local boot_margin_s pack_reserve_s restore_s barrier_s workload_s margin_s usable_s required_replay_s required_total_s surplus_s
  : > "$ndjson"
  while IFS='|' read -r slot stage flavor disk_gb role_mode engine snap_subdir needs_corpus engine_filter source sync_barrier workloads run_max; do
    [ -n "$slot" ] || continue
    IFS='|' read -r boot_margin_s pack_reserve_s restore_s barrier_s workload_s margin_s usable_s required_replay_s required_total_s surplus_s \
      < <(m_fleet_slot_budget "$role_mode" "$workloads" "$sync_barrier" "$run_max" "$slot")
    ud_sha=$(cat "$BUNDLE/user-data-$slot.sh.sha256" 2>/dev/null || echo "")
    jq -nc \
      --arg slot "$slot" --arg host "bench-engine-2026-12-$slot" \
      --argjson stage "$stage" --arg flavor "$flavor" --argjson disk_gb "$disk_gb" \
      --arg role_mode "$role_mode" --arg engine "$engine" --arg snap_subdir "$snap_subdir" \
      --argjson needs_corpus "$needs_corpus" --arg engine_filter "$engine_filter" \
      --arg source "$source" --argjson sync_barrier "$sync_barrier" \
      --arg workloads "$workloads" --argjson run_max_s "$run_max" \
      --argjson boot_margin_s "$boot_margin_s" --argjson pack_reserve_s "$pack_reserve_s" \
      --argjson restore_s "$restore_s" --argjson barrier_s "$barrier_s" \
      --argjson workload_s "$workload_s" --argjson margin_s "$margin_s" \
      --argjson usable_replay_s "$usable_s" --argjson required_replay_s "$required_replay_s" \
      --argjson required_total_s "$required_total_s" --argjson surplus_s "$surplus_s" \
      --arg user_data "user-data-$slot.sh" --arg user_data_sha256 "$ud_sha" \
      --arg zone "${BENCH_ZONE:-fr-par-1}" \
      '{slot:$slot, host:$host, stage:$stage, flavor:$flavor, disk_gb:$disk_gb, disk_type:"sbs_5k",
        zone:$zone, role_mode:$role_mode, engine:$engine,
        snap_subdir:(if $snap_subdir == "" then null else $snap_subdir end),
        needs_corpus:($needs_corpus == 1), engine_filter:$engine_filter,
        source:$source, sync_barrier:($sync_barrier == 1),
        workloads:(if $workloads == "" then [] else ($workloads | split(",")) end),
        run_max_s:$run_max_s, boot_margin_s:$boot_margin_s, pack_reserve_s:$pack_reserve_s,
        budget:{restore_s:$restore_s, barrier_s:$barrier_s, workload_s:$workload_s, margin_s:$margin_s,
          usable_replay_s:$usable_replay_s, required_replay_s:$required_replay_s,
          required_total_s:$required_total_s, surplus_s:$surplus_s},
        no_marker_before_t0_s:($run_max_s + 1500),
        user_data:$user_data, user_data_sha256:$user_data_sha256}' >> "$ndjson"
  done < <(m_fleet_slot_specs)
  jq -s --arg prefix "$S3_PREFIX" --arg zone "${BENCH_ZONE:-fr-par-1}" --argjson run_max_s "$RUN_MAX_M" --argjson run_max_build_s "$RUN_MAX_BUILD_M" \
    --argjson serve_boot_margin_s "${M_SERVE_BOOT_MARGIN_S:-300}" \
    --argjson g1_boot_margin_s "${M_G1_BOOT_MARGIN_S:-300}" \
    --argjson serve_pack_reserve_s "${M_SERVE_PACK_RESERVE_S:-300}" \
    --argjson serve_margin_s "${M_SERVE_MARGIN_S:-300}" \
    --argjson build_boot_margin_s "${M_BUILD_BOOT_MARGIN_S:-600}" \
    --argjson build_pack_reserve_s "${M_BUILD_PACK_RESERVE_S:-600}" \
    --argjson build_margin_s "${M_BUILD_MARGIN_S:-300}" \
    --argjson sync_wait_max_s "${M_SYNC_WAIT_MAX_S:-300}" '
    {
      schema: "campaign-v1/collector-m-fleet",
      role: "j",
      variant: "m",
      prefix: $prefix,
      output: "tmp/bench-cache/campaign-v1/results-m",
      zone: $zone,
      fallback_zones: (["fr-par-1", "fr-par-2", "fr-par-3"] | map(select(. != $zone))),
      interval_s: 15,
      sync_wait_max_s: $sync_wait_max_s,
      replica_fallback_s: 180,
      go_lead_s: 15,
      run_max_s: $run_max_s,
      run_max_build_s: $run_max_build_s,
      budget: {
        formula: "usable_replay_s = run_max_s - boot_margin_s - pack_reserve_s >= restore_s + barrier_s + workload_s + margin_s",
        serve_boot_margin_s: $serve_boot_margin_s,
        g1_boot_margin_s: $g1_boot_margin_s,
        serve_pack_reserve_s: $serve_pack_reserve_s,
        serve_margin_s: $serve_margin_s,
        build_boot_margin_s: $build_boot_margin_s,
        build_pack_reserve_s: $build_pack_reserve_s,
        build_margin_s: $build_margin_s
      },
      serving_caps: {cpus: 3.5, memory: "10g", es_heap: "3g", stop_timeout_s: 10},
      stages: {
        "0": {flavor: "PRO2-L", disk_gb: 150, slots: [.[] | select(.stage == 0) | .slot]},
        "1": {flavor: "BASIC3-X4C-16G", disk_gb: 100, slots: [.[] | select(.stage == 1) | .slot]}
      },
      slots: .
    }' "$ndjson" > "$BUNDLE/collector-m-fleet.json"
  rm -f "$ndjson"
}

# ---- 11. scan de secrets ---------------------------------------------------
# Deux couches (revue R6).
#   1. VALEURS : les valeurs vivantes des clés S3 sont écrites dans un fichier
#      de motifs mode 600, `grep -rlF -f` les cherche dans les fichiers texte,
#      puis le fichier est supprimé. Seuls chemins et nombre de correspondances
#      sont affichés, jamais une valeur.
#   2. NOMS : motif historique (`ACCESS_KEY=`, `SECRET_KEY=`), complété par
#      `ACCESS_KEY_ID` (manquait : `AWS_ACCESS_KEY_ID=…` passait) et par les
#      clés privées.
SECRET_RE='(ACCESS_KEY|SECRET_KEY|ACCESS_KEY_ID)=[A-Za-z0-9+/]{8,}|BEGIN [A-Z ]*PRIVATE KEY'

scan_secret_values() {
  # Renvoie 1 si une valeur vivante apparaît. Sans secret lisible (station de
  # travail sans /etc/bench/s3.env), la couche est sautée et c'est dit.
  local envfile=${S3_ENV_FILE:-/etc/bench/s3.env} pat hits rc=0 f n
  if [ ! -s "$envfile" ]; then
    log "scan par valeur : sauté (aucun secret S3 lisible sur cette machine)"
    return 0
  fi
  pat=$BENCH_CACHE/campaign-v1/.secret-values
  ( umask 077
    # shellcheck disable=SC1090
    . "$envfile"
    [ -n "${BENCH_S3_ACCESS_KEY:-}" ] && printf '%s\n' "$BENCH_S3_ACCESS_KEY"
    [ -n "${BENCH_S3_SECRET_KEY:-}" ] && printf '%s\n' "$BENCH_S3_SECRET_KEY"
  ) > "$pat" 2>/dev/null || true
  if [ ! -s "$pat" ]; then
    rm -f "$pat"
    log "scan par valeur : sauté (noms du secret absents de $envfile)"
    return 0
  fi
  hits=$(grep -rIlF -f "$pat" "${SCAN_TARGETS[@]}" 2>/dev/null || true)
  if [ -n "$hits" ]; then
    log "VALEUR DE SECRET DANS LE BUNDLE (chemins et comptes seulement) :"
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      n=$(grep -cF -f "$pat" "$f" 2>/dev/null || echo 1)
      printf '  %s (%s ligne(s))\n' "$f" "$n" >&2
    done <<< "$hits"
    rc=1
  fi
  rm -f "$pat"
  return "$rc"
}

check_user_data_no_key() {
  local ud=$1
  [ -f "$ud" ] || return 0
  if grep -qE 'REPLAY_KEY_HEX=[0-9a-fA-F]{64}' "$ud"; then
    log "CLÉ REPLAY_KEY_HEX TROUVÉE DANS $ud"
    return 1
  fi
  local allow_re='^export (MANIFEST_SHA256=[0-9a-f]{64}|TOOLCHAIN_SHA256=[0-9a-f]{64}|REPLAY_PACK_SHA256=[0-9a-f]{64}|SURCH_DIGEST=sha256:[0-9a-f]{64}|SURCH_BASELINE_DIGEST=sha256:[0-9a-f]{64}|SURCH_BASELINE_CONFIG=sha256:[0-9a-f]{64})$'
  if grep -vE "$allow_re" "$ud" \
    | grep -qE '(^|[^0-9a-fA-F])[0-9a-fA-F]{64}([^0-9a-fA-F]|$)'; then
    log "VALEUR 64-HEX INATTENDUE DANS $ud"
    return 1
  fi
  local block
  if grep -q '^# --- run-m-start ---$' "$ud"; then
    block=$(sed -n '/^# --- run-m-start ---$/,/^# --- run-m-end ---$/p' "$ud")
  elif grep -q '^export RUN_J_VARIANT=m$' "$ud"; then
    block=$(sed -n '/^export RUN_J_VARIANT=m$/,/^write_h_verifier()/p' "$ud")
  else
    return 0
  fi
  if printf '%s\n' "$block" \
    | grep -vE '^export (REPLAY_PACK_SHA256=[0-9a-f]{64}|SURCH_DIGEST=sha256:[0-9a-f]{64}|SURCH_BASELINE_DIGEST=sha256:[0-9a-f]{64}|SURCH_BASELINE_CONFIG=sha256:[0-9a-f]{64})$' \
    | grep -qE '(^|[^0-9a-fA-F])[0-9a-fA-F]{64}([^0-9a-fA-F]|$)'; then
    log "VALEUR 64-HEX INATTENDUE DANS LE BLOC RUN M DE $ud"
    return 1
  fi
  return 0
}

scan_secrets() {
  log "scan de secrets : valeurs vivantes puis motif de noms, clé privée, .env, user-data"
  local rc=0 hits ud
  # bundle 17 : `inputs/refs/` (référentiels hors git, --with-refs) est scanné
  # comme le reste ; il n'existait pas dans la liste.
  SCAN_TARGETS=("$BUNDLE/inputs/scripts" "$BUNDLE/inputs/surch" "$BUNDLE/inputs/fixtures"
                "$BUNDLE/inputs/compose" "$BUNDLE/manifest.json")
  [ -d "$BUNDLE/inputs/refs" ] && SCAN_TARGETS+=("$BUNDLE/inputs/refs")
  for ud in "$BUNDLE"/user-data-*.sh; do
    if [ -f "$ud" ]; then
      SCAN_TARGETS+=("$ud")
      check_user_data_no_key "$ud" || rc=1
    fi
  done
  scan_secret_values || rc=1
  # Seuls les fichiers texte sont scannés : les tarballs binaires donneraient
  # des correspondances sans signification.
  hits=$(grep -rIl -E "$SECRET_RE" "${SCAN_TARGETS[@]}" 2>/dev/null || true)
  if [ -n "$hits" ]; then
    log "SECRET(S) DANS LE BUNDLE (motif de noms) :"; printf '%s\n' "$hits" >&2; rc=1
  fi
  local envfiles
  envfiles=$(find "$BUNDLE" -name '.env' -o -name '*.env' | head -5)
  if [ -n "$envfiles" ]; then
    log "FICHIER D'ENV DANS LE BUNDLE :"; printf '%s\n' "$envfiles" >&2; rc=1
  fi
  if [ "$rc" -eq 0 ]; then
    log "scan de secrets : 0 correspondance"
  fi
  return "$rc"
}

# ---- 12. exécution ---------------------------------------------------------
collect_scripts
collect_matchid_src
collect_surch
collect_oracle
collect_realq
collect_g_bodies
if [ -n "$REUSE_DIR" ]; then
  collect_toolchain_reuse
elif [ "$SKIP_TOOLCHAIN" = "1" ]; then
  log "outillage : sauté (--skip-toolchain)"
else
  collect_toolchain
fi
if [ -n "$REUSE_DIR" ]; then
  collect_images_reuse
elif [ "$SKIP_IMAGES" = "1" ]; then
  log "images : sautées (--skip-images)"
else
  collect_images
fi
if [ "$SKIP_CORPUS" = "1" ]; then
  log "corpus : sauté (--skip-corpus)"
  CORPUS_SHA=${CORPUS_SHA:-unverified}
  CORPUS_BYTES=${CORPUS_BYTES:-0}
else
  collect_corpus
fi
write_manifest
write_user_data
if [ "$BUILD_J" = 1 ] && [ "${RUN_J_VARIANT:-j}" = m ]; then m_fleet_image_guard; fi
if [ "$BUILD_H" = 1 ]; then
  jq -n --arg prefix "$S3_PREFIX" --arg zone "$BENCH_ZONE" --argjson budget "$RUN_MAX_H" '{
    role:"h", prefix:$prefix, output:"tmp/bench-cache/campaign-v1/results-h",
    host:"bench-engine-2026-12-h", zone:$zone, interval_s:120, run_max_s:$budget,
    no_marker_before_t0_s:($budget+1500)
  }' > "$BUNDLE/collector-h.json"
fi
if [ "$BUILD_I" = 1 ]; then
  jq -n --arg prefix "$S3_PREFIX" --arg zone "$BENCH_ZONE" --argjson budget "$RUN_MAX_I" '{
    role:"i", prefix:$prefix, output:"tmp/bench-cache/campaign-v1/results-i",
    host:"bench-engine-2026-12-i", zone:$zone, interval_s:120, run_max_s:$budget,
    no_marker_before_t0_s:($budget+1500)
  }' > "$BUNDLE/collector-i.json"
fi
if [ "$BUILD_J" = 1 ]; then
  if [ "${RUN_J_VARIANT:-j}" = k ]; then
    jq -n --arg prefix "$S3_PREFIX" --arg zone "$BENCH_ZONE" --argjson budget "$RUN_MAX_J" '{
      role:"j", prefix:$prefix, output:"tmp/bench-cache/campaign-v1/results-k",
      host:"bench-engine-2026-12-k", zone:$zone, interval_s:120, run_max_s:$budget,
      no_marker_before_t0_s:($budget+1500)
    }' > "$BUNDLE/collector-k.json"
  elif [ "$RUN_J_VARIANT" = l ]; then
    jq -n --arg prefix "$S3_PREFIX" --arg zone "$BENCH_ZONE" --argjson budget "$RUN_MAX_J" '{
      role:"j", prefix:$prefix, output:"tmp/bench-cache/campaign-v1/results-l",
      host:"bench-engine-2026-12-l", zone:$zone, interval_s:120, run_max_s:$budget,
      no_marker_before_t0_s:($budget+1500)
    }' > "$BUNDLE/collector-l.json"
  elif [ "$RUN_J_VARIANT" = m ]; then
    jq -n --arg prefix "$S3_PREFIX" --arg zone "$BENCH_ZONE" --argjson budget "$RUN_MAX_M" '{
      role:"j", prefix:$prefix, output:"tmp/bench-cache/campaign-v1/results-m",
      host:"bench-engine-2026-12-m", zone:$zone, interval_s:15, run_max_s:$budget,
      no_marker_before_t0_s:($budget+1500)
    }' > "$BUNDLE/collector-m.json"
    write_m_fleet_collector
  elif [ "$RUN_J_VARIANT" = r ]; then
    jq -n --arg prefix "$S3_PREFIX" --arg zone "$BENCH_ZONE" --argjson budget "$RUN_MAX_J" '{
      role:"j", prefix:$prefix, output:"tmp/bench-cache/campaign-v1/results-j",
      host:"bench-engine-2026-12-r", zone:$zone, interval_s:120, run_max_s:$budget,
      no_marker_before_t0_s:($budget+1500)
    }' > "$BUNDLE/collector-r.json"
  else
    jq -n --arg prefix "$S3_PREFIX" --arg zone "$BENCH_ZONE" --argjson budget "$RUN_MAX_J" '{
      role:"j", prefix:$prefix, output:"tmp/bench-cache/campaign-v1/results-j",
      host:"bench-engine-2026-12-j", zone:$zone, interval_s:120, run_max_s:$budget,
      no_marker_before_t0_s:($budget+1500)
    }' > "$BUNDLE/collector-j.json"
  fi
fi
scan_secrets || die "le bundle contient un secret : rien n'est poussé"
upload

log "vérification du manifeste"
# Le corpus reste hors du bundle (2,09 Go poussés tels quels depuis son
# emplacement d'origine) : la workstation le saute, la VM le vérifie avec la
# même commande sans option (bootstrap.sh, étape 6).
VERIFY_ROLE=$REQUIRE
if [ "$H_DRAFT" = 1 ] && [ "$H_SURCH_PRESENT" = 0 ]; then VERIFY_ROLE=; fi
node "$B/manifest-verify.mjs" "$BUNDLE" "$BUNDLE/manifest.json" --no-corpus \
  --require-images="$VERIFY_ROLE" --json "$BENCH_CACHE/campaign-v1/manifest-check.json" | tail -3
[ "${PIPESTATUS[0]}" -eq 0 ] || die "manifest-verify : écart (voir $BENCH_CACHE/campaign-v1/manifest-check.json)"
# bundle 17 : un bundle --with-refs qui n'empreinte pas les quatre référentiels
# (non vides) ne part pas — c'est exactement ce qui a arrêté la première VM B.
if [ "$WITH_REFS" = "1" ]; then
  for ref in $REFS_FILES; do
    jq -e --arg p "refs/$ref" '.files | any(.path == $p and .bytes > 0 and (.sha256 | length) == 64)' \
      "$BUNDLE/manifest.json" >/dev/null || die "manifeste sans refs/$ref (non vide, empreinté)"
  done
  log "manifeste : les $(echo $REFS_FILES | wc -w) référentiels sont empreintés (refs/)"
fi

# W1-12 : bascule seulement une fois tout vérifié. `bundle/` n'est remplacé
# qu'ici : une construction ratée laisse la passe précédente intacte.
rm -rf "$BUNDLE_FINAL"
mv "$BUNDLE" "$BUNDLE_FINAL" || die "bascule $BUNDLE → $BUNDLE_FINAL impossible"
BUNDLE=$BUNDLE_FINAL
log "bundle publié : $BUNDLE ($(du -sh "$BUNDLE" | cut -f1))"
for _r in ${USER_DATA_ROLES//,/ }; do
  log "user-data : $BUNDLE/user-data-$_r.sh (sha256 $(cat "$BUNDLE/user-data-$_r.sh.sha256" 2>/dev/null || echo ?)) — à coller dans la requête k8s"
done
log "poussée : ${UPLOAD_STATUS:-not attempted}"
