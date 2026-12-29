#!/usr/bin/env bash
# run-b.sh — runner de la VM B (campaign v1, plan §4, phase par phase).
#
# La VM B mesure l'acceptation à l'échelle et le profil d'ingestion de
# production. Les deux moteurs tournent côte à côte, isolés par cpuset, avec les
# caps du plan : `bench-es` (heap 2304m, cpuset 0) et `bench-surch` (cpuset 1),
# 4608 MiB chacun, réseau `bench-net`, index `deces` — donc ni alias ni
# réindexation pour l'oracle et pour le backend.
#
#   ingest          bulk.mjs (profil prod, 30 × 500) — UN MOTEUR À LA FOIS
#                   (ES seul, puis surch seul : condition du P4 owner du 05/12)
#   idle            _count = N des deux côtés, puis repos (défaut 5 min)
#   parity          b1_oracle --skip-bootstrap --strict-hits (chauffe + une
#                   relance, `oracle-aborted.json` si interrompu), piles backend
#                   externes, isolation d'alias, replay.mjs --local --temoins
#   surch-load      ES arrêté, surch redémarré à froid, 3 rounds
#   squeeze-surch-<MiB>  étouffement de surch (P3 besoin contre besoin)
#   es-load         surch arrêté, ES redémarré à froid, 3 rounds
#   squeeze-es-<MiB>     étouffement d'ES (P3 besoin contre besoin)
#   surch-snapshot  snapshot S3 de l'index surch
#   surch-restore   conteneur neuf aux mêmes caps, restauration en
#                   `deces` (conteneur à part), _count, première requête
#   surch-restored-load 3 rounds sur l'index restauré
#   restored-parity replay.mjs --api sur la pile restaurée, puis compare.mjs
#                   contre la capture `es-1` de `parity`
#   pack            preuves, memoire.json, archive, marqueur, poussée
#
# Ce que ce runner NE fait pas, volontairement : il n'installe rien (bootstrap
# s'en charge), il ne décompresse pas le corpus (bulk.mjs lit le `.zst` en
# flux ; seul le corpus de charge est lu en flux via un FIFO), il ne pousse pas
# ses propres conclusions (le verdict se calcule sur la workstation, quand les
# arbres a/ et b/ sont réunis).
#
#   ./run-b.sh --local                  L3 local : pas d'extinction, mêmes caps
#   ./run-b.sh --no-poweroff            diagnostic : la VM reste allumée
#   ./run-b.sh --phases=ingest,idle     rejouer un sous-ensemble
#   ./run-b.sh --expect-count=10000 --corpus=<tranche .gz>   L2 à 10 000
#   ./run-b.sh --dry-run                imprime le plan, ne touche à rien
#   ./run-b.sh --check-expected         vérifie le contrat de preuve, ne lance rien
#
# Aucun `.env` n'est lu par ce script, aucun secret n'est affiché :
# /etc/bench/s3.env (mode 600) est recopié dans un fichier d'environnement
# mode 600 pour les seuls conteneurs surch, et supprimé au nettoyage. Les
# jetons du backend viennent de packages/engine-bench/.env, créé par stack.sh.
#
# fix3 (W1-02, même défaut que run-a.sh) : sans `-E` le trap ERR ne se déclenche
# pas dans les fonctions (tout le déroulé y vit), et `die` sortait sans
# emballer. Une seule sortie désormais : le trap EXIT passe par
# `finalize PARTIAL` si rien n'a été finalisé (die, commande ratée, signal).
if [[ ${BENCH_PROFILE:-} == reframe && ${1:-} =~ ^--(restore-body|restore|readback|reopen)$ ]]; then
  exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/native-restore.mjs" "$@"
fi
if [[ ${BENCH_PROFILE:-} == reframe ]]; then exit 2; fi
set -Eeuo pipefail
export LC_ALL=C
# W1-05 : cloud-init ne pose pas HOME ; `set -u` le rend fatal à la première lecture.
export HOME=${HOME:-/root}

IN=${BENCH_IN:-/srv/bench/in}
OUT=${BENCH_OUT:-/srv/bench/out}
RUN=${BENCH_RUN:-/srv/bench/run}
[ -s "$RUN/bench.env" ] && . "$RUN/bench.env"
export TMPDIR=$RUN
export PATH="$IN/toolchain/bin:$PATH"

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# exec-rehearsal (L2) : deux dispositions. Dans le dépôt, run-b.sh vit dans
# packages/engine-bench/campaign/ et stack.sh, replay.mjs, compare.mjs un cran
# au-dessus. Dans le bundle (VM B), tous les scripts sont aplatis dans
# inputs/scripts/ : ENGINE_BENCH est alors ce dossier. Avant, il valait
# inputs/ et le préflight mourait sur « stack.sh absent ».
if [ -s "$B/../stack.sh" ]; then
  ENGINE_BENCH=$(cd -- "$B/.." && pwd)
else
  ENGINE_BENCH=$B
fi
SURCH_REPO=${SURCH_REPO:-$IN/surch}
MATCHID_SRC=${MATCHID_SRC:-$IN/matchid}
# `stack.sh` écrit son .env et ses référentiels sous packages/engine-bench :
# la copie du bundle doit être inscriptible (elle l'est), jamais /tmp.
export BENCH_CACHE=${BENCH_CACHE:-$RUN/cache}
export BENCH_REFS_DIR=${BENCH_REFS_DIR:-$IN/refs}

MAPPING=${MAPPING:-$SURCH_REPO/tests/matchid_compat/deces/mapping_real.json}
SLICE=${SLICE:-$SURCH_REPO/tests/matchid_compat/deces/slice-10000-backend.ndjson.gz}
# fix3 : la fixture vit sous `tests/matchid_compat/replays/` (archivée ainsi par
# bundle.sh) ; l'ancien chemin `deces/replays/` n'existait pas, l'oracle partait
# sans rejeu.
REPLAY_FIXTURE=${REPLAY_FIXTURE:-$SURCH_REPO/tests/matchid_compat/replays/deces_backend.json}
CORPUS_ZST=${CORPUS_ZST:-$IN/corpus/deces-28M.ndjson.zst}
EXPECT_COUNT=${EXPECT_COUNT:-28917511}
INDEX=${INDEX:-deces}
# exec-rehearsal (L2) : l'index restauré garde le nom `deces`. Le conteneur
# restauré est un conteneur à part (bench-surch-restored), aucun conflit de nom ;
# et deces-backend interroge TOUJOURS `deces` pour /search (runRequest.ts:33,41
# codent l'index en dur, ES_INDEX n'y est pas lu). Avec `deces_restored`, la
# pile restaurée répondait vide à toutes les recherches (L2 : 6/62 cas
# identiques, 18 « réponse vide déterministe côté surch ») : la parité restaurée
# ne mesurait rien.
RESTORED=${RESTORED:-$INDEX}
SCALE_LABEL=${SCALE_LABEL:-}

DOCS=${DOCS:-500}
CONCURRENCY=${CONCURRENCY:-30}
ROUNDS=${ROUNDS:-3}
LOAD_CONCURRENCY=${LOAD_CONCURRENCY:-4}
LINK_CONCURRENCY=${LINK_CONCURRENCY:-2}
SETS=${SETS:-50}
SEED=${SEED:-42}
IDLE_S=${IDLE_S:-300}
HOLD_S=${HOLD_S:-300}

CPUSET_ES=${CPUSET_ES:-0}
CPUSET_SURCH=${CPUSET_SURCH:-1}
MEM_ENGINE=${MEM_ENGINE:-4608m}
ES_HEAP=${ES_HEAP:-2304m}
NET=${NET:-bench-net}
ES_PORT=${ES_PORT:-19200}
SURCH_PORT=${SURCH_PORT:-17700}
RESTORED_PORT=${RESTORED_PORT:-17702}
API_ES_PORT=${API_ES_PORT:-18080}
API_SURCH_PORT=${API_SURCH_PORT:-18081}

ES_NAME=bench-es
SURCH_NAME=bench-surch
RESTORED_NAME=bench-surch-restored
ES_VOLUME=bench-es-data
SURCH_VOLUME=bench-surch-data
RESTORED_VOLUME=bench-surch-restored-data
ES_URL="http://127.0.0.1:$ES_PORT"
SURCH_URL="http://127.0.0.1:$SURCH_PORT"
RESTORED_URL="http://127.0.0.1:$RESTORED_PORT"

# Images étiquetées par bundle.sh (digests gelés) : mêmes que la VM A.
# Addendum `addendum-image-25eca75.md`, section du 2026-12-07 : le candidat est
# ghcr.io/rhanka/surch@sha256:e6d4355b… (main 4a578ce). L'étiquette est celle que
# `bundle.sh` crée (`SURCH_TAG`) ; celle du manifeste prime, pour que runner et
# bundle ne puissent pas nommer deux images.
ES_IMAGE=${ES_IMAGE:-campaign-v1/es:8.6.1}
SURCH_IMAGE_DEFAULT=campaign-v1/surch:sha-4a578ce
if [ -z "${SURCH_IMAGE:-}" ] && [ -s "$IN/manifest.json" ]; then
  SURCH_IMAGE=$(jq -r '.surch.tag // empty' "$IN/manifest.json" 2>/dev/null || true)
fi
SURCH_IMAGE=${SURCH_IMAGE:-$SURCH_IMAGE_DEFAULT}
BACKEND_IMAGE=${BACKEND_IMAGE:-matchid/deces-backend:engine-bench-ref10k}
ORACLE=${ORACLE:-$IN/oracle/b1_oracle}
# R9 : `b1_oracle` abandonne au premier dépassement de son délai interne de 5 s
# et ne rend aucun rapport — C2 resterait ouverte sans que personne ne sache
# pourquoi. L'oracle livré doit donc être bâti à partir du patch de harnais qui
# porte ce délai à 120 s, et son attestation (empreinte du binaire + délai) doit
# accompagner le binaire. Sans attestation, le runner le dit ; avec une
# attestation fausse, il refuse de partir.
ORACLE_TIMEOUT_MIN_S=${ORACLE_TIMEOUT_MIN_S:-120}
ORACLE_ATTESTATION=${ORACLE_ATTESTATION:-$(dirname -- "$ORACLE")/b1_oracle.patch.json}

S3_ENV_FILE=${S3_ENV_FILE:-/etc/bench/s3.env}
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
S3_REGION=${S3_REGION:-fr-par}
S3_PREFIX=${S3_PREFIX:-campaign-v1}
# W1-06 : un nom fixe (`snap` sous `snap/b`) rend la deuxième exécution
# impossible (« snapshot already exists ») et mélange deux campagnes dans le
# même dépôt. Nom et chemin portent l'identifiant de l'exécution.
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-b}
S3_SNAP_PATH=${S3_SNAP_PATH:-snap/b-$RUN_ID}
SNAP_NAME=${SNAP_NAME:-snap-$RUN_ID}
# Grille d'étranglement (P3 besoin contre besoin) : le cap de service 4608 MiB
# est démontré par la jambe de charge elle-même, la grille ne liste donc que les
# paliers à prouver par `docker update`.
# fix3 (W1-07) : même échelle que run-a.sh, jusqu'à 1024 MiB, sinon un plancher
# surch sous 2048 ne serait jamais mesuré (et la grille P3 de criteres.json va
# jusqu'à 1024).
SQUEEZE=${SQUEEZE:-4096 3584 3072 2560 2048 1536 1024}
# R7 : `surch-api` tourne en `nonroot` ; le volume de données doit lui
# appartenir. `alpine:3` est livrée par `bundle.sh` — le chown ne demande ni
# droit hôte ni image supplémentaire.
SURCH_UID=${SURCH_UID:-65532}
SURCH_GID=${SURCH_GID:-65532}
CHOWN_IMAGE=${CHOWN_IMAGE:-alpine:3}

# Budgets (plan §4, VM B, revue R8). L'ingestion 28,9 M au profil 30 × 500 vaut
# ~66 min au débit validé (7 932 docs/s corrigés) : la fenêtre de 50 min du plan
# était trop courte de 15 %. Chaque phase a son budget ; le déroulé se coupe
# selon les règles ci-dessous plutôt que de dépasser la deadline.
T_INGEST=7200 T_IDLE=900 T_PARITY=2700 T_LOAD=2700 T_SNAP=900 T_RESTORE=4500 T_SQUEEZE=1800 T_PACK=900
# Coupes du plan §5 : au-delà de T0+2:30 l'ingestion a mangé la marge de
# l'étranglement, au-delà de T0+3:00 la restauration passe à un seul round.
CUT_SQUEEZE_S=$(( 2 * 3600 + 30 * 60 ))
CUT_RESTORED_ROUNDS_S=$(( 3 * 3600 ))
T0_EPOCH=$(date -u +%s)

POWEROFF=1
LOCAL=0
DRY=0
CHECK_EXPECTED=0
PUSH=1
PHASES=
VERDICT_RESULTS=${VERDICT_RESULTS:-}

# run-c (campaign-v1/run-c-readme.md) : `RUN_B_AS_LIB=1` fait de ce fichier une
# bibliothèque. run-c.sh le source pour ses fonctions (moteurs, oracle, parité,
# snapshot, preuves, emballage) : ni ses arguments ni le déroulé de la VM B ne
# sont alors lus, et le contrat de preuve, l'étiquette du rôle et le préfixe du
# journal sont ceux de l'appelant (EXPECTED_FILES, ROLE_TAG, RUNNER_TAG).
RUN_B_AS_LIB=${RUN_B_AS_LIB:-0}
ROLE_TAG=${ROLE_TAG:-b}
RUNNER_TAG=${RUNNER_TAG:-run-b}
EXPECTED_FILES=${EXPECTED_FILES:-$B/expected-files-b.txt}

if [ "$RUN_B_AS_LIB" != 1 ]; then
for arg in "$@"; do
  case "$arg" in
    --local) LOCAL=1; POWEROFF=0 ;;
    --no-poweroff) POWEROFF=0 ;;
    --dry-run) DRY=1; POWEROFF=0; PUSH=0 ;;
    --check-expected) CHECK_EXPECTED=1; POWEROFF=0; PUSH=0 ;;
    --no-push) PUSH=0 ;;
    --no-squeeze) SQUEEZE= ;;
    --squeeze=*) SQUEEZE=${arg#*=} ;;
    --phases=*) PHASES=${arg#*=} ;;
    --expect-count=*) EXPECT_COUNT=${arg#*=} ;;
    --corpus=*) CORPUS_ZST=${arg#*=} ;;
    --scale=*) SCALE_LABEL=${arg#*=} ;;
    --idle=*) IDLE_S=${arg#*=} ;;
    -h|--help) sed -n '2,41p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'usage : %s [--local] [--no-poweroff] [--dry-run] [--check-expected] [--no-push] [--no-squeeze | --squeeze="3584 3072"] [--phases=a,b] [--expect-count=N] [--corpus=<fichier>] [--scale=<label>] [--idle=S]\n' "$0" >&2; exit 2 ;;
  esac
done
fi

log() { printf '[%s %s] %s\n' "$RUNNER_TAG" "$(date -u +%H:%M:%S)" "$*" >&2; }

# Preuve de VM louée exigée pour éteindre (incident du 22/12/2026 : le poste de
# développement a été éteint par une répétition). cloud-init écrit ce fichier à
# chaque démarrage, dans un tmpfs, d'après la source de données détectée. Sa
# simple présence ne suffit pas : le poste a aussi cloud-init (désactivé). Chemin
# et valeur en dur : aucune variable d'environnement ne les change. Fonction
# identique dans stop.sh, run-a.sh et run-b.sh (contrôlé par bootstrap.test.sh).
guarded_poweroff() { # guarded_poweroff <raison journalisée>
  local cloud=
  # Lire jusqu'à EOF ; un NUL termine read avec succès et invalide la preuve.
  if { IFS= read -r -d '' cloud < /run/cloud-init/cloud-id; } 2>/dev/null; then
    cloud=
  fi
  cloud=${cloud%$'\n'}
  case "$cloud" in
    scaleway|openstack) ;;
    *)
      log "shutdown-refused-no-vm-proof : /run/cloud-init/cloud-id = $(printf '%q' "${cloud:-absent}") (cloud-id acceptés : scaleway, openstack), machine laissée allumée"
      return 0
      ;;
  esac
  log "extinction ($1)"
  systemctl poweroff >/dev/null 2>&1 || poweroff -f || true
}

# W1-02 : `die` sort par le trap EXIT, qui emballe en PARTIAL avec cette raison.
die() { REASON=${REASON:-"$*"}; log "FAIL: $*"; exit 1; }
now_ms() { date +%s%3N; }

# fix3 — conditions de mesure confirmées par surch (addendum 2026-12-07) : ni
# `SURCH_FUZZY_UNION` ni `SURCH_ORDERED_SORT` (ni leurs variantes `_MAX_*`) ne
# doivent être posés ; les défauts activent l'union des dictionnaires et le tri
# ordonné. Ils n'atteignent un conteneur que par un fichier d'environnement ou un
# `-e` explicite, mais un bench.env ou un user-data qui les porterait serait
# hérité par fair-ab.sh : on les retire ici, une fois, et on le dit (noms seuls).
# run-c : `SURCH_SOURCE_FETCH_PROFILE*` aussi (analysis-a : le conteneur fair-ab
# de la VM A en portait, valeurs non relevées, que le restauré n'avait pas). Les
# deux moteurs de la campagne tournent sans ces variables.
SURCH_TOGGLES_RE='^SURCH_(FUZZY_UNION|ORDERED_SORT|SOURCE_FETCH_PROFILE)'
if [ "${RUN_J:-0}" = 1 ]; then
  SURCH_TOGGLES_RE='^SURCH_(FUZZY_UNION|ORDERED_SORT|SOURCE_FETCH_PROFILE|PHASE_METRICS)'
fi
SURCH_TOGGLES_STRIPPED=
for _v in $(compgen -v | grep -E "$SURCH_TOGGLES_RE" || true); do
  SURCH_TOGGLES_STRIPPED="$SURCH_TOGGLES_STRIPPED $_v"
  unset "$_v"
done
unset _v
SURCH_TOGGLES_STRIPPED=${SURCH_TOGGLES_STRIPPED# }
[ -z "$SURCH_TOGGLES_STRIPPED" ] \
  || log "conditions surch : variable(s) retirée(s) de l'environnement (défauts exigés) : $SURCH_TOGGLES_STRIPPED"
ORDERED_SORT_METRIC=surch_field_sort_ordered_terms_total

RUN_DEADLINE_EPOCH=${RUN_DEADLINE_EPOCH:-0}
if [ "$RUN_DEADLINE_EPOCH" = "0" ]; then
  # R8 : 7 h de deadline pour la VM B (ingestion 70 min de créneau, 120 de
  # timeout), au lieu des 6 h d'un `RUN_MAX_S` unique aux deux rôles.
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + ${RUN_MAX_S:-25200} ))
fi
budget_left() { [ "$(( RUN_DEADLINE_EPOCH - $(date -u +%s) ))" -ge "$1" ]; }

# Toutes les commandes extérieures passent par ici : en `--dry-run` elles sont
# seulement imprimées, ce qui permet de relire le déroulé sans conteneur.
run() {
  if [ "$DRY" = "1" ]; then
    printf 'DRY %s\n' "$*" >&2
    return 0
  fi
  "$@"
}

# `--check-expected` ne lit que le contrat de preuve : il ne doit rien écrire,
# donc ni le journal de phases ni le fichier de phase ne sont ouverts.
# run-c : en bibliothèque, l'appelant l'invoque après avoir lu ses arguments.
init_outputs() {
  [ "$CHECK_EXPECTED" != "1" ] || return 0
  # exec-rehearsal : $RUN porte le fichier d'env surch (write_surch_env) ; lancé
  # hors bootstrap, il n'existait pas.
  mkdir -p "$OUT/run" "$RUN"
  if [ "$DRY" != "1" ]; then
    : > "$OUT/phases.ndjson"
    # exec-rehearsal §8 : fenêtres de transition de CETTE exécution seulement.
    : > "$OUT/transitions.ndjson"
    rm -f "$OUT/transition"
  else
    : > "$OUT/dry-run.txt"
  fi
  printf 'boot\n' > "$OUT/phase"
}
[ "$RUN_B_AS_LIB" = 1 ] || init_outputs

phase() {
  if [ "$DRY" = "1" ]; then
    printf '{"t":"%s","phase":"%s","dry":true}\n' "$(date -u +%FT%TZ)" "$1" >> "$OUT/dry-run.txt"
  else
    printf '{"t":"%s","phase":"%s"}\n' "$(date -u +%FT%TZ)" "$1" >> "$OUT/phases.ndjson"
  fi
  printf '%s\n' "$1" > "$OUT/phase"
  log "=== phase $1 (budget restant $(( (RUN_DEADLINE_EPOCH - $(date -u +%s)) / 60 )) min) ==="
}
phase_enabled() {
  [ -z "$PHASES" ] && return 0
  case ",$PHASES," in *",$1,"*) return 0 ;; *) return 1 ;; esac
}

# ---- transitions déclarées (exec-rehearsal §8) -----------------------------
# L2 attempt 7 : G0 FAIL sans aucun écart de cap. Un échantillon lu pendant le
# redémarrage de bench-surch (surch-load) portait le cpuset "0", et le sampler
# a calé 11,5 s pendant un palier d'étouffement ES. Le runner déclare donc ses
# transitions :
#   `transition_begin <nature> <conteneur> [libellé]` / `transition_end <nature> <conteneur>`
#   - `$OUT/transitions.ndjson` : un événement begin/end horodaté à la ms, lu par
#     memoire.mjs (--transitions) : un écart d'échantillonnage couvert par une
#     fenêtre est rapporté, pas compté pour G0 ;
#   - `$OUT/transition` : une ligne « <conteneur> <nature> » par transition
#     ouverte de nature start/stop/restart ; le sampler marque les échantillons
#     de CE conteneur, que memoire.mjs écarte du cap de service. Un palier
#     (`squeeze`) n'y figure pas : sa phase est déjà hors cap de service.
# Natures : start (création/démarrage jusqu'à la réponse HTTP), stop, restart
# (redémarrage ou recréation au même nom jusqu'à la réponse), squeeze (palier
# d'étouffement entier).
transition_event() {
  local event=$1 kind=$2 container=$3 label=${4:-}
  printf '{"t":"%s","event":"%s","kind":"%s","container":"%s","label":"%s","phase":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" "$event" "$kind" "$container" "${label//\"/}" \
    "$(tr -d '\r\n"' < "$OUT/phase" 2>/dev/null)" >> "$OUT/transitions.ndjson"
}
transition_begin() {
  local kind=$1 container=$2 label=${3:-}
  [ "$DRY" = "1" ] && return 0
  transition_event begin "$kind" "$container" "${label:-$kind $container}"
  if [ "$kind" != squeeze ]; then
    printf '%s %s\n' "$container" "$kind" >> "$OUT/transition"
  fi
  return 0
}
transition_end() {
  local kind=$1 container=$2 reste
  [ "$DRY" = "1" ] && return 0
  transition_event end "$kind" "$container"
  if [ "$kind" != squeeze ] && [ -f "$OUT/transition" ]; then
    reste=$(grep -v -x -F "$container $kind" "$OUT/transition" 2>/dev/null || true)
    if [ -n "$reste" ]; then printf '%s\n' "$reste" > "$OUT/transition.part" && mv "$OUT/transition.part" "$OUT/transition"
    else rm -f "$OUT/transition"; fi
  fi
  return 0
}

# ---- secret S3 -------------------------------------------------------------
S3_ON=0
SURCH_ENV=
load_s3() {
  [ -s "$S3_ENV_FILE" ] || { log "S3 désactivé : $S3_ENV_FILE absent (restauration sautée)"; return 0; }
  # shellcheck disable=SC1090
  . "$S3_ENV_FILE"
  if [ -z "${BENCH_S3_BUCKET:-}" ] || [ -z "${BENCH_S3_ACCESS_KEY:-}" ] || [ -z "${BENCH_S3_SECRET_KEY:-}" ]; then
    die "secret S3 incomplet : noms BENCH_S3_* attendus (valeurs jamais affichées)"
  fi
  S3_BUCKET=$BENCH_S3_BUCKET
  export AWS_ACCESS_KEY_ID=$BENCH_S3_ACCESS_KEY AWS_SECRET_ACCESS_KEY=$BENCH_S3_SECRET_KEY
  export AWS_REGION=$S3_REGION AWS_DEFAULT_REGION=$S3_REGION
  S3_ON=1
  log "S3 activé : bucket présent, clés chargées (valeurs non affichées)"
}

# review-fix3 F6/F10(b) (exec-rehearsal) : le fichier d'environnement surch est
# écrit TOUJOURS, plus seulement quand S3 est actif. Sans S3 (répétition L2 en
# local), surch tournait sans `SURCH_DATA_DIR` : l'index ne survivait pas au
# redémarrage à froid de surch-load. Seules les clés S3 dépendent de S3_ON.
# Hors de $OUT : le scan de secrets refuse toute archive qui contient un .env,
# et ce fichier existe au moment de l'emballage.
write_surch_env() {
  SURCH_ENV=$RUN/.surch.env
  (
    umask 077
    {
      # R7 : sans `SURCH_DATA_DIR`, un snapshot est logique v1 et la
      # restauration ré-ingère les documents (des heures à 28,9 M) ; sans
      # `SURCH_POSTINGS_DISK`, les postings vivent en RAM (100 %), ce qui
      # n'est ni la configuration validée ni celle du P3.
      echo "SURCH_DATA_DIR=/data"
      echo "SURCH_POSTINGS_DISK=1"
      echo "SURCH_SOURCE_COMPRESS=1"
      if [ "$S3_ON" = 1 ]; then
        echo "SURCH_S3_CLIENT_DEFAULT_ACCESS_KEY=$BENCH_S3_ACCESS_KEY"
        echo "SURCH_S3_CLIENT_DEFAULT_SECRET_KEY=$BENCH_S3_SECRET_KEY"
      fi
    } > "$SURCH_ENV"
  )
}

# review-fix3 F10(b) : UN seul jeu d'arguments pour TOUT conteneur surch
# (ingestion, paliers d'étranglement, restauré) — l'env validé de l'addendum,
# budgets d'indexation compris. Le restauré les reçoit aussi : sa jambe de charge
# et sa mémoire se mesurent alors dans les mêmes conditions que l'index d'origine.
# `SURCH_ENV_REQUIRED` est relu dans chaque conteneur (`surch-image.json`,
# `env.all_containers_complete`, contrôle G0 `surch_env_complete`).
SURCH_ENV_REQUIRED="SURCH_DATA_DIR SURCH_DENSIFY_BUDGET_DOCS SURCH_ELASTIC_PRODUCT_COMPAT SURCH_FLUSH_BUDGET_BYTES SURCH_MERGE_FANIN SURCH_MERGE_MAX_DOCS SURCH_PORT SURCH_POSTINGS_DISK SURCH_SOURCE_COMPRESS"
surch_env_args() {
  SURCH_RUN_ENV=(-e SURCH_HOST=0.0.0.0 -e SURCH_PORT=9200 -e SURCH_ELASTIC_PRODUCT_COMPAT=1
    -e SURCH_DATA_DIR=/data -e SURCH_POSTINGS_DISK=1 -e SURCH_SOURCE_COMPRESS=1
    -e "SURCH_FLUSH_BUDGET_BYTES=${SURCH_FLUSH_BUDGET_BYTES:-268435456}"
    -e "SURCH_MERGE_FANIN=${SURCH_MERGE_FANIN:-8}"
    -e "SURCH_MERGE_MAX_DOCS=${SURCH_MERGE_MAX_DOCS:-7000000}"
    -e "SURCH_DENSIFY_BUDGET_DOCS=${SURCH_DENSIFY_BUDGET_DOCS:-1000000}")
  if [ -n "${SURCH_ENV:-}" ] && [ -s "$SURCH_ENV" ]; then SURCH_RUN_ENV+=(--env-file "$SURCH_ENV"); fi
}

cleanup() {
  rm -f "${SURCH_ENV:-/nonexistent}"
  if [ "$DRY" = "1" ] || [ "$CHECK_EXPECTED" = "1" ]; then return 0; fi
  # --local / --no-poweroff : les conteneurs restent pour le diagnostic.
  if [ "$POWEROFF" != "1" ]; then
    log "conteneurs conservés ($ES_NAME, $SURCH_NAME, $RESTORED_NAME) : --local/--no-poweroff"
    return 0
  fi
  # Seuls les conteneurs de CE runner sont arrêtés : jamais de prune.
  docker rm -f "$ES_NAME" "$SURCH_NAME" "$RESTORED_NAME" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}

# ---- préflight -------------------------------------------------------------
builder_leftovers() {
  local live
  live=$(docker ps --format '{{.Names}}') || return 1
  awk '/^(bench-|engine-bench-ext-|fairab-)/' <<< "$live"
}

preflight() {
  log "préflight"
  if [ "$DRY" = "1" ]; then
    # --dry-run sert à relire le déroulé, pas à valider une VM : images, oracle,
    # référentiels et corpus n'existent pas forcément sur la machine de relecture.
    log "--dry-run : préflight d'environnement sauté"
    return 0
  fi
  local missing='' tool
  for tool in docker jq curl node zstd; do
    command -v "$tool" >/dev/null || missing="$missing $tool"
  done
  local tsx
  tsx=$(command -v tsx || true)
  [ -n "$tsx" ] || missing="$missing tsx"
  [ -z "$missing" ] || die "outils manquants :$missing"
  [ -s "$MAPPING" ] || die "mapping absent : $MAPPING"
  local is_run_m=0 env_variant=${RUN_J_VARIANT:-} manifest_is_m=0 manifest_baseline_tag=
  if [ -s "$IN/manifest.json" ]; then
    jq -e 'type == "object"' "$IN/manifest.json" >/dev/null 2>&1 \
      || die "manifeste invalide : $IN/manifest.json"
    if jq -e '.runM | type == "object"' "$IN/manifest.json" >/dev/null 2>&1; then
      manifest_is_m=1
      manifest_baseline_tag=$(jq -r '.runM.baselineTag // ""' "$IN/manifest.json")
    fi
    if [ "$env_variant" = m ] && [ "$manifest_is_m" != 1 ]; then
      die "RUN_J_VARIANT=m mais $IN/manifest.json ne déclare pas runM"
    fi
    if [ "$manifest_is_m" = 1 ] && [ "$env_variant" != m ]; then
      die "RUN_J_VARIANT=${env_variant:-<unset>} mais $IN/manifest.json déclare runM"
    fi
    is_run_m=$manifest_is_m
  elif [ "$env_variant" = m ]; then
    die "RUN_J_VARIANT=m exige $IN/manifest.json pour vérifier la variante"
  fi
  if [ "$is_run_m" != 1 ] || [ "${VM_NEEDS_CORPUS_ZST:-1}" = 1 ]; then
    [ -s "$CORPUS_ZST" ] || die "corpus absent : $CORPUS_ZST"
  fi
  [ -s "$SURCH_REPO/scripts/bench/deces-backend-load.ts" ] || die "rejeu de charge absent du bundle"
  [ -f "$SURCH_REPO/scripts/matchid/gen-deces-backend-load.ts" ] || die "générateur de corpus de charge absent"
  [ -x "$ORACLE" ] || die "oracle absent ou non exécutable : $ORACLE"
  [ -s "$ENGINE_BENCH/stack.sh" ] || die "stack.sh absent : $ENGINE_BENCH/stack.sh"
  [ -x "$B/bulk.mjs" ] || [ -s "$B/bulk.mjs" ] || die "bulk.mjs absent du bundle"
  [ -s "$B/temoins-28M.mjs" ] || die "temoins-28M.mjs absent"
  if [ "$is_run_m" != 1 ]; then
    local ref manquant=0
    for ref in wikidata.json communes.json disposable-mail.txt userDB.json; do
      [ -s "$BENCH_REFS_DIR/$ref" ] || { log "référentiel absent : $BENCH_REFS_DIR/$ref (bundle.sh --with-refs)"; manquant=1; }
    done
    [ "$manquant" = "0" ] || die "référentiels incomplets : les piles backend répondraient 500 sur toute recherche"
  fi
  if [ "$is_run_m" = 1 ]; then
    local baseline_img=${SURCH_BASELINE_IMAGE:-$manifest_baseline_tag}
    local eng_sel=${M_ENGINE:-${VM_ENGINE_FILTER:-all}}
    if [ -z "$manifest_baseline_tag" ]; then
      # bundle.sh (m_needs_baseline_image) écrit baselineTag=null quand le bundle ne
      # sert que des constructeurs surch-w*, qui ne lancent que l'image candidate.
      # SURCH_BASELINE_IMAGE n'y est que le défaut de run-j.sh : rien à comparer.
      case "${M_ROLE_MODE:-}:$eng_sel" in
        build:surch-w1|build:surch-w8|build:surch-w30) ;;
        *) die "runM.baselineTag absent de $IN/manifest.json : admis pour un constructeur surch-w* seulement (mode=${M_ROLE_MODE:-<unset>}, moteur=$eng_sel)" ;;
      esac
    elif [ -n "${SURCH_BASELINE_IMAGE:-}" ] && [ "$SURCH_BASELINE_IMAGE" != "$manifest_baseline_tag" ]; then
      die "SURCH_BASELINE_IMAGE ($SURCH_BASELINE_IMAGE) ≠ manifeste runM.baselineTag ($manifest_baseline_tag)"
    fi
    case "$eng_sel" in
      es)
        docker image inspect "$ES_IMAGE" >/dev/null 2>&1 || die "image ES absente : $ES_IMAGE"
        ;;
      surch-candidate|candidate|surch-w1|surch-w8|surch-w30)
        docker image inspect "$SURCH_IMAGE" >/dev/null 2>&1 || die "image surch absente : $SURCH_IMAGE"
        docker image inspect "$CHOWN_IMAGE" >/dev/null 2>&1 || die "image utilitaire absente : $CHOWN_IMAGE (elle doit venir du bundle, rôle $ROLE_TAG)"
        ;;
      surch-baseline|baseline)
        docker image inspect "$baseline_img" >/dev/null 2>&1 || die "image surch baseline absente : $baseline_img"
        docker image inspect "$CHOWN_IMAGE" >/dev/null 2>&1 || die "image utilitaire absente : $CHOWN_IMAGE (elle doit venir du bundle, rôle $ROLE_TAG)"
        ;;
      ''|all)
        docker image inspect "$ES_IMAGE" >/dev/null 2>&1 || die "image ES absente : $ES_IMAGE"
        docker image inspect "$SURCH_IMAGE" >/dev/null 2>&1 || die "image surch absente : $SURCH_IMAGE"
        docker image inspect "$baseline_img" >/dev/null 2>&1 || die "image surch baseline absente : $baseline_img"
        docker image inspect "$CHOWN_IMAGE" >/dev/null 2>&1 || die "image utilitaire absente : $CHOWN_IMAGE (elle doit venir du bundle, rôle $ROLE_TAG)"
        ;;
      *)
        docker image inspect "$ES_IMAGE" >/dev/null 2>&1 || die "image ES absente : $ES_IMAGE"
        docker image inspect "$SURCH_IMAGE" >/dev/null 2>&1 || die "image surch absente : $SURCH_IMAGE"
        docker image inspect "$baseline_img" >/dev/null 2>&1 || die "image surch baseline absente : $baseline_img"
        docker image inspect "$CHOWN_IMAGE" >/dev/null 2>&1 || die "image utilitaire absente : $CHOWN_IMAGE (elle doit venir du bundle, rôle $ROLE_TAG)"
        ;;
    esac
  else
    docker image inspect "$ES_IMAGE" >/dev/null 2>&1 || die "image ES absente : $ES_IMAGE"
    docker image inspect "$SURCH_IMAGE" >/dev/null 2>&1 || die "image surch absente : $SURCH_IMAGE"
    docker image inspect "$BACKEND_IMAGE" >/dev/null 2>&1 || die "image backend absente : $BACKEND_IMAGE"
    # analysis-b : sur B', `alpine:3` (rôle « a » seul dans le manifeste 17) n'était
    # pas chargée et `docker run` l'a tirée de Docker Hub. L'image utilitaire vient
    # du bundle, jamais du réseau : absente = arrêt nommé (et `--pull=never` plus bas).
    docker image inspect "$CHOWN_IMAGE" >/dev/null 2>&1 || die "image utilitaire absente : $CHOWN_IMAGE (elle doit venir du bundle, rôle $ROLE_TAG)"
  fi
  docker compose version >/dev/null 2>&1 || die "plugin docker compose absent"
  # Rien d'une autre session ne doit tourner : deux moteurs mesurés par deux
  # clients, ou deux piles externes du même côté, fausseraient tout.
  local leftovers
  if [[ $is_run_m == 1 && ${M_ROLE_MODE:-} == build ]]; then
    # Builders have private UUID names. A stopped container is inert. A live
    # benchmark still invalidates the measurement, even under a legacy name.
    leftovers=$(builder_leftovers) || die "inventaire Docker indisponible"
  else
    leftovers=$(docker ps -a --format '{{.Names}}' | grep -E "^($ES_NAME|$SURCH_NAME|$RESTORED_NAME|engine-bench-ext-)" || true)
  fi
  [ -z "$leftovers" ] || die "conteneurs déjà présents : $(echo "$leftovers" | tr '\n' ' ')"
  if [ "$LOCAL" = "1" ]; then
    # L3 : ≥ 45 GB libres (plan §2) et assez de mémoire pour deux moteurs de
    # 4608 MiB plus les piles backend.
    local dispo_gb mem_avail
    dispo_gb=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
    mem_avail=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
    [ "${dispo_gb:-0}" -ge 45 ] || die "L3 : ${dispo_gb}GB libres sur / < 45GB"
    [ "$mem_avail" -ge 10240 ] || die "L3 : ${mem_avail}MiB disponibles < 10240MiB (deux moteurs de 4608 MiB)"
    log "préflight L3 ok : ${dispo_gb}GB libres, ${mem_avail}MiB disponibles"
  fi
  log "préflight ok"
}

# ---- échantillonneur -------------------------------------------------------
SAMPLER_PID=
start_sampler() {
  phase sampler-on
  if [ "$DRY" = "1" ]; then log "DRY sampler"; return 0; fi
  # W1-04 : les bits d'exécution ne survivent pas au bucket : lancé par bash.
  [ -s "$IN/scripts/sampler.sh" ] || die "sampler.sh absent : $IN/scripts/sampler.sh"
  bash "$IN/scripts/sampler.sh" --out "$OUT" --interval 2 &
  SAMPLER_PID=$!
  log "sampler démarré (pid $SAMPLER_PID)"
}
stop_sampler() {
  [ -n "$SAMPLER_PID" ] || return 0
  : > "$OUT/run/stop"
  local _
  for _ in $(seq 1 30); do kill -0 "$SAMPLER_PID" 2>/dev/null || break; sleep 1; done
  kill "$SAMPLER_PID" 2>/dev/null || true
  wait "$SAMPLER_PID" 2>/dev/null || true
  SAMPLER_PID=
  log "sampler arrêté ($(wc -l < "$OUT/sampler.ndjson" 2>/dev/null || echo 0) lignes)"
}

# ---- moteurs ---------------------------------------------------------------
network_up() {
  docker network inspect "$NET" >/dev/null 2>&1 || run docker network create "$NET"
}

wait_http() {
  local url=$1 name=$2 deadline=${3:-300} start
  if [ "$DRY" = "1" ]; then log "DRY attente $name ($url)"; return 0; fi
  start=$(date -u +%s)
  while [ "$(( $(date -u +%s) - start ))" -lt "$deadline" ]; do
    curl -fsS -o /dev/null "$url/" 2>/dev/null && { log "$name répond après $(( $(date -u +%s) - start ))s"; return 0; }
    sleep 2
  done
  die "$name ne répond pas sur $url après ${deadline}s"
}

# review-fix3 F10(a) : le même `docker run` sert le cap de service et chaque
# palier d'étranglement ; seuls le cap et le tas changent (tas = cap/2, comme
# run-a et fair-ab.sh@d209516:3459-3466). `es_docker_run <mem> <heap>`.
es_docker_run() {
  local mem=$1 heap=$2
  shift 2
  local -a limits=(--cpuset-cpus "$CPUSET_ES")
  local -a mem_args=()
  local -a extra_mounts=()
  if [ "$#" -gt 0 ]; then
    limits=()
    local _a
    for _a in "$@"; do
      [ "$_a" = "--uncapped" ] && continue
      limits+=("$_a")
    done
  fi
  if [ -n "$mem" ] && [ "$mem" != "uncapped" ]; then
    mem_args=(--memory "$mem" --memory-swap "$mem")
  fi
  if [ -n "${ES_CONFIG_VOLUME:-}" ]; then
    extra_mounts+=(-v "$ES_CONFIG_VOLUME:/usr/share/elasticsearch/config")
  fi
  run docker rm -f "$ES_NAME" >/dev/null 2>&1 || true
  run docker run -d --name "$ES_NAME" --network "$NET" \
    "${limits[@]}" "${mem_args[@]}" \
    "${extra_mounts[@]}" \
    -v "$ES_VOLUME:/usr/share/elasticsearch/data" \
    -e cluster.name=campaign-v1-b -e discovery.type=single-node \
    -e xpack.security.enabled=false -e xpack.ml.enabled=false \
    -e bootstrap.memory_lock=false -e "ES_JAVA_OPTS=-Xms$heap -Xmx$heap" \
    -e cluster.routing.allocation.disk.threshold_enabled=false \
    -e LOG4J_FORMAT_MSG_NO_LOOKUPS=true \
    -p "127.0.0.1:$ES_PORT:9200" "$ES_IMAGE"
}

# `surch_docker_run <nom> <volume> <port> <cpuset> <mem>` : env validé complet
# (surch_env_args) pour tout conteneur surch.
surch_docker_run() {
  local name=$1 volume=$2 port=$3 cpuset=$4 mem=$5
  shift 5
  local -a limits=(--cpuset-cpus "$cpuset")
  local -a mem_args=()
  if [ "$#" -gt 0 ]; then
    limits=()
    local _a
    for _a in "$@"; do
      [ "$_a" = "--uncapped" ] && continue
      limits+=("$_a")
    done
  fi
  if [ -n "$mem" ] && [ "$mem" != "uncapped" ]; then
    mem_args=(--memory "$mem" --memory-swap "$mem")
  fi
  surch_env_args
  run docker rm -f "$name" >/dev/null 2>&1 || true
  run docker run -d --name "$name" --network "$NET" \
    "${limits[@]}" "${mem_args[@]}" \
    -v "$volume:/data" \
    "${SURCH_RUN_ENV[@]}" \
    -p "127.0.0.1:$port:9200" "$SURCH_IMAGE"
}

start_es() {
  phase es-start
  run docker volume create "$ES_VOLUME"
  transition_begin start "$ES_NAME"
  es_docker_run "$MEM_ENGINE" "$ES_HEAP"
  wait_http "$ES_URL" "$ES_NAME" 300
  transition_end start "$ES_NAME"
  record_caps "$ES_NAME" es
}

# R7 (suite) : `surch-api` tourne en `nonroot` et l'image ne porte pas de
# `/data`. Un volume docker neuf est créé en `root:root`, donc dès que
# `SURCH_DATA_DIR=/data` entre dans le jeu de variables, le conteneur meurt sur
# `Permission denied /data/indices` (constaté sur le leg local du 06/12). Le
# volume est attribué à `nonroot` avant le lancement du moteur, avec l'image
# utilitaire du bundle (aucun ajout de dépendance).
prepare_surch_volume() {
  local volume=$1
  run docker volume create "$volume"
  # analysis-b : `--pull=never` — l'image utilitaire est celle du bundle ;
  # absente, le volume n'est pas préparé (jamais un tirage Docker Hub).
  if ! run docker run --rm --pull=never --user 0:0 -v "$volume:/data" "$CHOWN_IMAGE" \
      chown "$SURCH_UID:$SURCH_GID" /data; then
    die "volume $volume : attribution à $SURCH_UID:$SURCH_GID impossible (SURCH_DATA_DIR=/data ne pourrait pas s'ouvrir)"
  fi
}

start_surch() {
  local name=$1 volume=$2 port=$3 cpuset=$4
  phase "$([ "$name" = "$RESTORED_NAME" ] && echo restored-start || echo surch-start)"
  transition_begin start "$name"
  run docker rm -f "$name"
  # R7 : `SURCH_DATA_DIR` pointe un volume docker, attribué à `nonroot` avant
  # que le moteur n'ouvre `/data`.
  prepare_surch_volume "$volume"
  # review-fix3 F10(b) : plus d'exception pour le restauré (budgets compris).
  surch_docker_run "$name" "$volume" "$port" "$cpuset" "$MEM_ENGINE"
  wait_http "http://127.0.0.1:$port" "$name" 300
  transition_end start "$name"
  record_caps "$name" "$([ "$name" = "$RESTORED_NAME" ] && echo surch-restored || echo surch)"
  record_env_names "$name"
  surch_conditions_record "$name"
}

# R7, done-check : la liste des NOMS de variables du conteneur, jamais les
# valeurs (les clés S3 y sont).
record_env_names() {
  local name=$1 noms
  if [ "$DRY" = "1" ]; then log "DRY env de $name"; return 0; fi
  # fix3 : gabarit `split` : docker ne sort que les NOMS, les valeurs (clés S3)
  # ne traversent plus aucun tube.
  noms=$(docker inspect -f '{{range .Config.Env}}{{index (split . "=") 0}}{{"\n"}}{{end}}' "$name" 2>/dev/null \
    | grep -v '^$' | sort | tr '\n' ' ' || true)
  printf '%s\n' "$noms" > "$OUT/env-names-$([ "$name" = "$RESTORED_NAME" ] && echo surch-restored || echo surch).txt"
  log "env $name (noms seuls) : $noms"
}

stop_engine() {
  local name=$1
  transition_begin stop "$name"
  run docker stop -t "${STOP_ENGINE_TIMEOUT_S:-60}" "$name"
  transition_end stop "$name"
  log "$name arrêté"
}

restart_engine() {
  # Redémarrage à froid du moteur mesuré : la mesure « après redémarrage de
  # processus » du plan §4 est un conteneur relancé, pas un cache chaud.
  local name=$1 url=$2
  # exec-rehearsal §8 : la fenêtre court jusqu'à la réponse HTTP (L2 attempt 7 :
  # un échantillon pris pendant ce redémarrage a lu le cpuset "0").
  transition_begin restart "$name"
  run docker restart -t 60 "$name"
  wait_http "$url" "$name" 300
  transition_end restart "$name"
  record_caps "$name" "$name-redemarre"
}

count_of() {
  local url=$1 index=$2
  curl -sS "$url/$index/_count" 2>/dev/null | jq -r '.count // "erreur"' 2>/dev/null || printf 'injoignable\n'
}

record_count() {
  local engine=$1 when=$2 url=$3 index=$4 count
  count=$(count_of "$url" "$index")
  # Un compte illisible reste `null` : verdict.mjs le lit comme une preuve
  # manquante, jamais comme un compte exact.
  jq -nc --arg engine "$engine" --arg when "$when" --arg count "$count" --argjson expected "$EXPECT_COUNT" \
    '{engine:$engine, when:$when, count:($count|tonumber?), expected:$expected}' >> "$OUT/counts.jsonl"
  log "_count $engine ($when) : $count / attendu $EXPECT_COUNT"
}

record_caps() {
  # G0 : les caps se relisent dans le cgroup v2, jamais dans les arguments.
  local container=$1 label=$2 id dir
  if [ "$DRY" = "1" ]; then log "DRY caps $label"; return 0; fi
  id=$(docker inspect -f '{{.Id}}' "$container" 2>/dev/null) || return 0
  # exec-rehearsal : `find` sort en 1 dès qu'un sous-dossier est illisible
  # (scopes d'autres sessions) ; sous `set -e` + trap ERR, cela tuait le runner.
  dir=$(find /sys/fs/cgroup -maxdepth 3 -name "docker-$id.scope" -print -quit 2>/dev/null || true)
  jq -nc --arg lib "$label" --arg container "$container" \
    --arg mem_max "$(head -1 "$dir/memory.max" 2>/dev/null || echo unknown)" \
    --arg mem_swap "$(head -1 "$dir/memory.swap.max" 2>/dev/null || echo unknown)" \
    --arg cpuset "$(head -1 "$dir/cpuset.cpus.effective" 2>/dev/null || echo unknown)" \
    --arg cpu_max "$(head -1 "$dir/cpu.max" 2>/dev/null || echo unknown)" \
    '{label:$lib, container:$container, memory_max:$mem_max, memory_swap_max:$mem_swap, cpuset_cpus_effective:$cpuset, cpu_max:$cpu_max}' \
    >> "$OUT/caps.jsonl"
}

# ---- corpus de charge ------------------------------------------------------
LOAD=$OUT/run/load-corpus.json
LOAD_PROVENANCE=$OUT/load-corpus-provenance.json
prepare_load() {
  phase load-corpus
  if [ -s "$LOAD" ]; then
    log "corpus de charge déjà présent : $LOAD"
    write_load_provenance
    return 0
  fi
  if [ "$DRY" = "1" ]; then
    log "DRY génération du corpus de charge ($SETS jeux) depuis $CORPUS_ZST via FIFO"
    log "DRY provenance : load-corpus-provenance.json (sha256, jeux, graine) — R16"
    return 0
  fi
  # Le générateur lit un fichier nu ou `.gz`, jamais un `.zst`, et il fait sa
  # réservoir sur TOUT le corpus : le laisser lire un extrait changerait le
  # corpus de charge par rapport à la VM A. Un FIFO alimenté par `zstd -dc`
  # donne une passe complète sans écrire 15 GB sur disque.
  # bundle 17 (R16) : le générateur inscrit le NOM du fichier lu dans la
  # description du corpus de charge (`corpus.split('/').pop()`). Le FIFO
  # s'appelait `corpus.fifo` : requêtes identiques à celles de la VM A (vérifié
  # en répétition, même empreinte des `requests`), mais fichier différent, donc
  # empreinte différente et verdict INCONCLUSIVE (R16). Il porte maintenant le
  # nom du corpus décompressé de la VM A (`deces-28M.ndjson`), dans son dossier.
  # run-c (répétition L2 du bundle 18) : avec l'extrait 10k (`….ndjson.gz`),
  # le FIFO gardait le suffixe `.gz` alors que `zstd -dc` y écrit du NDJSON nu ;
  # le générateur décompressait encore et mourait sur « incorrect header
  # check ». Les deux suffixes compressés sont retirés : `deces-28M.ndjson.zst`
  # donne toujours `deces-28M.ndjson` (VM, empreinte R16 inchangée).
  local fifo_dir=$RUN/corpus-fifo fifo fifo_name
  mkdir -p "$fifo_dir"
  fifo_name=$(basename -- "$CORPUS_ZST")
  fifo_name=${fifo_name%.zst}
  fifo_name=${fifo_name%.gz}
  fifo=$fifo_dir/$fifo_name
  rm -f "$fifo"
  mkfifo "$fifo"
  zstd -dc "$CORPUS_ZST" > "$fifo" &
  local feeder=$!
  local rc=0
  MATCHID_BACKEND_SRC="$MATCHID_SRC/packages/deces-backend/src" \
  NODE_PATH="$SURCH_REPO/scripts/matchid/stubs" \
  SETS="$SETS" SEED="$SEED" \
    timeout "$T_PARITY" tsx "$SURCH_REPO/scripts/matchid/gen-deces-backend-load.ts" "$fifo" > "$LOAD.part" || rc=$?
  wait "$feeder" 2>/dev/null || true
  rm -f "$fifo"
  [ "$rc" -eq 0 ] || die "génération du corpus de charge en échec (rc=$rc)"
  mv "$LOAD.part" "$LOAD"
  log "corpus de charge : $(wc -c < "$LOAD") octets ($SETS jeux, graine $SEED)"
  write_load_provenance
}

# R16 : les deux VM et L3 jouent le MÊME corpus de charge ; G0 en vérifie
# l'empreinte. La provenance est écrite sur la VM B comme sur la workstation.
write_load_provenance() {
  [ -s "$LOAD" ] || return 0
  local sha
  sha=$(sha256sum "$LOAD" | cut -d' ' -f1)
  jq -nc --arg sha "$sha" --arg source "$([ -s "$B/load-corpus-provenance.json" ] && echo bundled || echo generated-here)" \
    --argjson sets "$SETS" --argjson seed "$SEED" --argjson bytes "$(wc -c < "$LOAD")" \
    '{schema:"bench.load-corpus.v1", source:$source, sha256:$sha, sets:$sets, seed:$seed, bytes:$bytes}' \
    > "$LOAD_PROVENANCE"
  log "provenance du corpus de charge : sha256 ${sha:0:12}… ($SETS jeux, graine $SEED)"
}

# ---- charge ----------------------------------------------------------------
# R20 : le pilote d'origine laisse ES servir les deux formes /agg depuis son
# cache de requête pendant que surch recalcule. `load-driver-patch.mjs` en
# produit une copie dérivée qui pose `request_cache=false` sur chaque `_search`
# MESURÉE ; la source de surch reste en lecture seule.
DRIVER=$RUN/campaign-v1/deces-backend-load.ts
DRIVER_PROVENANCE=$OUT/load-driver-patch.json
prepare_driver() {
  phase load-driver
  if [ "$DRY" = "1" ]; then
    log "DRY pilote de charge dérivé (request_cache=false sur les mesures, R20) → $DRIVER"
    return 0
  fi
  [ -s "$DRIVER" ] && { log "pilote dérivé déjà présent : $DRIVER"; return 0; }
  mkdir -p "$(dirname "$DRIVER")"
  node "$B/load-driver-patch.mjs" \
      --source "$SURCH_REPO/scripts/bench/deces-backend-load.ts" \
      --dest "$DRIVER" --provenance "$DRIVER_PROVENANCE" --harness-commit "$(printf '%s' "${HARNESS_COMMIT:-d209516}")" \
      > /dev/null || die "copie dérivée du pilote de charge impossible (source inattendue ?)"
  log "pilote dérivé : $(basename "$DRIVER") ($(jq -r '.patches | length' "$DRIVER_PROVENANCE" 2>/dev/null || echo '?') patchs, source $(jq -r '.source_sha256[0:12]' "$DRIVER_PROVENANCE" 2>/dev/null || echo '?')…)"
}

# ---- fix3 : tri ordonné et identité de l'image (copie de run-a.sh) ---------
ordered_sort_snapshot() {
  # ordered_sort_snapshot <url> <jambe> <before|after>
  local url=$1 leg=$2 moment=$3 out=$OUT/.ordered.tmp code parsed present=false value=null
  code=$(timeout 60 curl -sS -o "$out" -w '%{http_code}' "$url/_prometheus_metrics" 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then
    # Compteur enregistré au premier usage : absent avec une réponse 200 = 0.
    parsed=$(awk -v m="$ORDERED_SORT_METRIC" '
      index($0, m) == 1 {
        rest = substr($0, length(m) + 1)
        if (rest ~ /^\{/) sub(/^\{[^}]*\}/, "", rest)
        else if (rest !~ /^[ \t]/) next
        split(rest, a, " "); s += a[1]; n++
      }
      END { printf "%s %d\n", (n > 0 ? "true" : "false"), s + 0 }' "$out" 2>/dev/null || echo "false 0")
    present=${parsed%% *}
    value=${parsed##* }
  fi
  rm -f "$out"
  case "$code" in ''|*[!0-9]*) code=0 ;; esac
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg leg "$leg" --arg moment "$moment" --arg metric "$ORDERED_SORT_METRIC" \
    --argjson http "$code" --argjson present "$present" --argjson value "$value" \
    '{t:$t, engine:"surch", leg:$leg, moment:$moment, metric:$metric,
      http_status:(if $http == 0 then null else $http end), present:$present, value:$value}' \
    >> "$OUT/ordered-sort.jsonl"
  log "surch : $ORDERED_SORT_METRIC ($leg, $moment) = $value (HTTP $code)"
}

ordered_sort_summary() {
  # Une ligne par jambe : avant, après, delta, `grew`. `measured_legs_grew`
  # porte sur les jambes MESURÉES de P1 (charge principale et index restauré).
  [ -s "$OUT/ordered-sort.jsonl" ] || return 0
  jq -s --arg metric "$ORDERED_SORT_METRIC" '
    (group_by(.leg) | map(
       (map(select(.moment == "before")) | .[0]) as $b
       | (map(select(.moment == "after")) | .[-1]) as $a
       | {leg: .[0].leg, engine: "surch",
          before: ($b.value // null), after: ($a.value // null),
          http_before: ($b.http_status // null), http_after: ($a.http_status // null)}
       | .delta = (if (.before | type) == "number" and (.after | type) == "number" then .after - .before else null end)
       | .grew = (if .delta == null then null else .delta > 0 end))) as $legs
    | ([$legs[] | select(.leg == "surch-load" or .leg == "surch-restored-load")]) as $measured
    | {schema: "campaign-v1/ordered-sort", metric: $metric,
       rule: "the counter must grow across every measured surch load leg (else the sort fell back to the _source path: P1 OPEN)",
       legs: $legs,
       measured_legs: [$measured[].leg],
       measured_legs_grew: (if ($measured | length) == 0 then null
                            elif all($measured[]; .grew == true) then true
                            elif any($measured[]; .grew == false) then false
                            else null end)}' \
    "$OUT/ordered-sort.jsonl" > "$OUT/ordered-sort.json" 2>/dev/null \
    || log "ordered-sort.json non écrit (relevés illisibles)"
}

surch_conditions_record() {
  # surch_conditions_record <conteneur> : digest de l'image et absence des
  # bascules, relues dans le conteneur. `docker inspect` ne sort que les NOMS de
  # variables (gabarit `split`), jamais les valeurs : les clés S3 y sont (R6).
  local container=$1 names toggles
  names=$(docker inspect -f '{{range .Config.Env}}{{index (split . "=") 0}}{{"\n"}}{{end}}' "$container" 2>/dev/null \
    | grep -v '^$' | sort -u || true)
  toggles=$(printf '%s\n' "$names" | grep -E "${SURCH_TOGGLES_RE:-^SURCH_(FUZZY_UNION|ORDERED_SORT|SOURCE_FETCH_PROFILE)}" || true)
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg c "$container" \
    --arg names "$names" --arg toggles "$toggles" \
    '{t:$t, container:$c, env_names:($names | split("\n") | map(select(length > 0))),
      toggles_present:($toggles | split("\n") | map(select(length > 0)))}' \
    >> "$OUT/surch-conditions.jsonl"
  if [ -n "$toggles" ]; then
    log "ATTENTION conditions surch : $container porte $(printf '%s' "$toggles" | tr '\n' ' ')(défauts exigés) — P1 restera OPEN"
  else
    log "conditions surch : $container sans SURCH_FUZZY_UNION*, SURCH_ORDERED_SORT* ni SURCH_SOURCE_FETCH_PROFILE* (défauts)"
  fi
}

surch_image_record() {
  # `surch-image.json` : l'image mesurée, son digest épinglé (manifeste du
  # bundle) et ce que docker en dit sur la VM. Sur le magasin classique d'Ubuntu
  # 24.04, `.Id` est le digest de CONFIG ; on le compare à
  # `images[].archive.config_digest` du manifeste (identité lue dans l'archive
  # par bundle.sh), et on garde l'étiquette de révision OCI.
  local id revision pinned_digest pinned_ref commit config_digest repo_digests archive_manifest=''
  id=$(docker image inspect -f '{{.Id}}' "$SURCH_IMAGE" 2>/dev/null || echo absent)
  revision=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$SURCH_IMAGE" 2>/dev/null || true)
  repo_digests=$(docker image inspect -f '{{join .RepoDigests " "}}' "$SURCH_IMAGE" 2>/dev/null || true)
  pinned_digest='' pinned_ref='' commit='' config_digest=''
  if [ -s "$IN/manifest.json" ]; then
    pinned_digest=$(jq -r '.surch.pinnedDigest // .surch.digest // empty' "$IN/manifest.json" 2>/dev/null || true)
    pinned_ref=$(jq -r '.surch.image // empty' "$IN/manifest.json" 2>/dev/null || true)
    commit=$(jq -r '.surch.imageCommit // empty' "$IN/manifest.json" 2>/dev/null || true)
    config_digest=$(jq -r --arg tag "$SURCH_IMAGE" '[.images[]? | select(.tag == $tag) | .archive.config_digest // empty][0] // empty' "$IN/manifest.json" 2>/dev/null || true)
    # exec-rehearsal : sur le magasin containerd, après `docker load` de
    # l'archive du bundle, `.Id` est le digest du MANIFESTE de l'archive (ni la
    # config, ni l'index épinglé du registre). Constaté sur la station : .Id
    # ad1d2272… = archive.manifest_digest. C'est une troisième preuve d'identité.
    archive_manifest=$(jq -r --arg tag "$SURCH_IMAGE" '[.images[]? | select(.tag == $tag) | .archive.manifest_digest // empty][0] // empty' "$IN/manifest.json" 2>/dev/null || true)
  fi
  local conditions='[]'
  [ -s "$OUT/surch-conditions.jsonl" ] && conditions=$(jq -sc '.' "$OUT/surch-conditions.jsonl" 2>/dev/null || echo '[]')
  local toggles_required="unset (defaults: fuzzy union on, ordered sort on; SURCH_SOURCE_FETCH_PROFILE* unset)"
  if [ "${RUN_J:-0}" = 1 ]; then
    toggles_required="unset (defaults: fuzzy union on, ordered sort on; SURCH_SOURCE_FETCH_PROFILE* and SURCH_PHASE_METRICS* unset)"
  fi
  jq -n --arg tag "$SURCH_IMAGE" --arg id "$id" --arg revision "$revision" --arg repo "$repo_digests" \
    --arg pinnedDigest "$pinned_digest" --arg pinnedRef "$pinned_ref" --arg commit "$commit" \
    --arg configDigest "$config_digest" --arg archiveManifest "${archive_manifest:-}" --arg stripped "$SURCH_TOGGLES_STRIPPED" \
    --argjson conditions "$conditions" --arg required "$SURCH_ENV_REQUIRED" --arg togglesReq "$toggles_required" \
    '{schema:"campaign-v1/surch-image",
      tag:$tag, image_id:$id,
      repo_digests:($repo | split(" ") | map(select(length > 0))),
      revision_label:(if $revision == "" or $revision == "<no value>" then null else $revision end),
      pinned:{ref:(if $pinnedRef == "" then null else $pinnedRef end),
              digest:(if $pinnedDigest == "" then null else $pinnedDigest end),
              image_commit:(if $commit == "" then null else $commit end),
              archive_config_digest:(if $configDigest == "" then null else $configDigest end)},
      identity:{
        id_matches_archive_config:(if $configDigest == "" or $id == "absent" then null else ($id == $configDigest) end),
        id_matches_archive_manifest:(if $archiveManifest == "" or $id == "absent" then null else ($id == $archiveManifest) end),
        id_or_repo_digest_matches_pin:(if $pinnedDigest == "" or $id == "absent" then null
          else (($id == $pinnedDigest) or (($repo | split(" ")) | any(endswith("@" + $pinnedDigest)))) end),
        revision_matches_commit:(if $revision == "" or $revision == "<no value>" or $commit == "" then null else ($revision == $commit) end)},
      toggles:{required:$togglesReq,
               stripped_from_runner_env:($stripped | split(" ") | map(select(length > 0))),
               per_container:$conditions,
               all_containers_clean:(if ($conditions | length) == 0 then null
                                     else all($conditions[]; (.toggles_present | length) == 0) end)},
      env:{required:($required | split(" ")),
           rule:"review-fix3 F10(b): every surch container (index, squeeze, restored) carries the validated env",
           missing_per_container:[$conditions[] | {container, missing:(($required | split(" ")) - .env_names)} | select((.missing | length) > 0)],
           all_containers_complete:(if ($conditions | length) == 0 then null
                                    else all($conditions[]; (($required | split(" ")) - .env_names | length) == 0) end)}}' \
    > "$OUT/surch-image.json" 2>/dev/null || log "surch-image.json non écrit"
}

# Compteur de hits du cache de requête (ES) : lu autour de chaque jambe mesurée.
cache_hits() {
  local url=$1 valeur
  valeur=$(timeout 60 curl -fsS "$url/_stats/request_cache?filter_path=_all.total.request_cache.hit_count" 2>/dev/null \
    | jq -r '._all.total.request_cache.hit_count // empty' 2>/dev/null || true)
  printf '%s\n' "${valeur:-null}"
}

# R20 : une jambe mesurée tourne sans round « caches ouverts » (CACHE_ON_ROUND=0)
# pour que le delta de hits soit lisible ; une jambe informative garde le round.
#
# fix3 : le pilote dérivé relit lui-même les compteurs avant/après CHAQUE passe
# (`PASS_PROBE`) : les hits retenus sont ceux des passes mesurées seules ; la
# passe de chauffe n'y entre plus. Sans ce bloc (pilote ancien), le delta de
# jambe entier est gardé — un majorant, jamais une soustraction. Côté surch, le
# compteur `surch_field_sort_ordered_terms_total` est relevé autour de la jambe.
charge() {
  local url=$1 index=$2 out=$3 rounds=$4 log_file=$5 moteur=${6:-}
  local avant apres hits delta=null source probe=es jambe
  case "${moteur:-$index}" in surch*) probe=surch ;; esac
  jambe="${moteur:-$index}-load"
  avant=$(cache_hits "$url")
  [ "$probe" = surch ] && ordered_sort_snapshot "$url" "$jambe" before
  PASS_PROBE=$probe CACHE_ON_ROUND=0 timeout "$T_LOAD" tsx "$DRIVER" \
      --url "$url" --replay "$LOAD" --index "$index" --out "$out" \
      --concurrency "$LOAD_CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds "$rounds" \
      > "$log_file" 2>&1 || log "charge $index : le rejeu a signalé des erreurs (conservées dans $(basename "$out"))"
  [ "$probe" = surch ] && ordered_sort_snapshot "$url" "$jambe" after
  apres=$(cache_hits "$url")
  if [ "$avant" != "null" ] && [ "$apres" != "null" ]; then delta=$(( apres - avant )); fi
  hits=$(jq -r '.driver_patch.pass_probe.measured_request_cache_hits // empty' "$out" 2>/dev/null || true)
  if [ -n "$hits" ] && [ "$hits" != null ]; then
    source="driver-pass-probe (passes mesurées seules)"
  else
    hits=$delta
    source="leg-delta-upper-bound (_stats/request_cache, CACHE_ON_ROUND=0)"
  fi
  jq -nc --arg leg "load-$index" --arg jambe "$jambe" --arg engine "${moteur:-$index}" --argjson hits "$hits" \
    --argjson delta "$delta" --argjson rounds "$rounds" --arg source "$source" \
    '{leg:$leg, load_leg:$jambe, engine:$engine, measured:true, rounds:$rounds, request_cache_hits:$hits, leg_delta:$delta, source:$source}' \
    >> "$OUT/cache-stats.jsonl"
  log "charge $index : hits de cache de requête sur les passes mesurées = ${hits} ($source)"
}

# Jambe INFORMATIVE (jamais décisive) : le même corpus avec les caches ouverts,
# pour montrer l'ampleur du biais que R20 corrige.
charge_cache_on() {
  local url=$1 index=$2 out=$3 log_file=$4 moteur=${5:-}
  local avant apres hits
  [ "$DRY" = "1" ] && { log "DRY jambe informative caches ouverts pour $index"; return 0; }
  avant=$(cache_hits "$url")
  PASS_PROBE=$(case "${moteur:-$index}" in surch*) echo surch ;; *) echo es ;; esac) \
  CACHE_ON_ROUND=1 timeout "$T_LOAD" tsx "$DRIVER" \
      --url "$url" --replay "$LOAD" --index "$index" --out "$out" \
      --concurrency "$LOAD_CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds 1 \
      > "$log_file" 2>&1 || log "charge informative $index : erreurs (voir $(basename "$log_file"))"
  apres=$(cache_hits "$url")
  hits=null
  if [ "$avant" != "null" ] && [ "$apres" != "null" ]; then hits=$(( apres - avant )); fi
  jq -nc --arg leg "load-$index-cache-on" --arg engine "${moteur:-$index}" --argjson hits "$hits" \
    '{leg:$leg, engine:$engine, measured:false, rounds:1, request_cache_hits:$hits, source:"jambe informative, caches ouverts"}' \
    >> "$OUT/cache-stats.jsonl"
}

# R15 : sans vidage du cache de pages, le conteneur redémarré relit des pages
# qui restent comptées au premier cgroup : le cap de 4608 MiB ne mesure plus
# l'empreinte du moteur. L3 (sans root) saute l'étape et le dit.
# run-c : `DROP_APPLIED` (true/false) dit au palier si le vidage a eu lieu.
# run-c (répétition) : `DROP_CACHES_DRY=1` fait passer le vidage par le même
# chemin (sync, écriture, relevé) mais écrit `3` dans $RUN/drop_caches.dry au
# lieu de /proc/sys/vm/drop_caches, root ou non. Le vidage est alors inscrit
# `simulated:true` (DROP_SIMULATED), et verdict.mjs refuse un plancher bâti sur
# un vidage simulé : une répétition ne passe jamais pour une mesure.
drop_caches() {
  local moment=$1 cible=/proc/sys/vm/drop_caches simule=false
  DROP_APPLIED=false
  DROP_SIMULATED=false
  if [ "$DRY" = "1" ]; then log "DRY sync; echo 3 > /proc/sys/vm/drop_caches ($moment)"; return 0; fi
  if [ "${DROP_CACHES_DRY:-0}" = "1" ]; then
    cible=$RUN/drop_caches.dry
    simule=true
  elif [ "$LOCAL" = "1" ] || [ "$(id -u)" != "0" ]; then
    log "drop_caches sauté (pas root, $moment) : les pages restent chargées — dit dans cache-vidages.txt"
    printf '{"moment":"%s","applied":false,"reason":"pas root"}\n' "$moment" >> "$OUT/cache-vidages.txt"
    return 0
  fi
  sync
  if echo 3 > "$cible" 2>/dev/null; then
    DROP_APPLIED=true
    DROP_SIMULATED=$simule
    awk -v moment="$moment" -v simule="$simule" '/^Cached:/{c=$2} /^MemAvailable:/{m=$2} END{printf "{\"moment\":\"%s\",\"applied\":true,\"simulated\":%s,\"cached_kib\":%s,\"mem_available_kib\":%s}\n", moment, simule, c, m}' \
      /proc/meminfo >> "$OUT/cache-vidages.txt"
    if [ "$simule" = true ]; then
      log "drop_caches SIMULÉ ($moment, DROP_CACHES_DRY=1 : écrit dans $cible) : Cached=$(awk '/^Cached:/{print $2}' /proc/meminfo) KiB"
    else
      log "drop_caches appliqué ($moment) : Cached=$(awk '/^Cached:/{print $2}' /proc/meminfo) KiB"
    fi
  else
    log "drop_caches refusé ($moment)"
    printf '{"moment":"%s","applied":false,"reason":"écriture refusée"}\n' "$moment" >> "$OUT/cache-vidages.txt"
  fi
}

warm_up() {
  # Une requête lente « à froid » mesurerait le premier accès disque, pas le
  # moteur : le plan demande une montée en température avant les rounds.
  local url=$1 index=$2
  if [ "$DRY" = "1" ]; then log "DRY warm-up $index"; return 0; fi
  curl -fsS -XPOST "$url/$index/_search" -H 'content-type: application/json' \
    -d '{"query":{"match":{"NOM":"MARTIN"}},"size":1}' > /dev/null 2>&1 || true
  curl -fsS "$url/$index/_count" > /dev/null 2>&1 || true
}

# ---- piles backend externes (B8) -------------------------------------------
ext_up() {
  local side=$1 engine=$2 index=$3
  # exec-rehearsal (L2) : par bash, comme sampler.sh (W1-04) — dans le bundle,
  # les scripts d'engine-bench arrivent sans bit d'exécution et l'appel direct
  # mourait en 126 (« Permission denied ») au début de la parité.
  run bash "$ENGINE_BENCH/stack.sh" ext-up "$side" "$engine" "$NET" "$index"
}
ext_down() {
  local side=$1
  run bash "$ENGINE_BENCH/stack.sh" ext-down "$side"
}

# ---- isolation d'alias (R13) ----------------------------------------------
# `compose.ext.yml` ne pose l'alias `elasticsearch` que sur le réseau de SA
# pile ; cette barrière le vérifie sur les journaux : chaque proxy ne doit avoir
# parlé qu'à son propre amont, jamais au conteneur de l'autre côté.
check_alias_isolation() {
  phase alias-isolation
  if [ "$DRY" = "1" ]; then
    log "DRY isolation d'alias : un proxy ne voit que son amont (R13)"
    return 0
  fi
  local side proxy amont autre journal etrangers lignes ok
  local details='[]'
  for side in es surch; do
    # analysis-b : le nom lu était `engine-bench-proxy-<côté>`, qui n'existe pas
    # (journal vide, ok=null sur B'). compose.ext.yml nomme le proxy
    # `engine-bench-ext-${EXT_SIDE}-proxy`.
    proxy="engine-bench-ext-$side-proxy"
    if [ "$side" = "es" ]; then amont=$ES_NAME; autre=$SURCH_NAME; else amont=$SURCH_NAME; autre=$ES_NAME; fi
    journal=$OUT/run/proxy-$side.log
    if timeout 120 docker logs --tail 4000 "$proxy" > "$journal" 2>/dev/null; then
      lignes=$(wc -l < "$journal")
      etrangers=$(grep -c -- "$autre" "$journal" 2>/dev/null || true)
      etrangers=${etrangers:-0}
      ok=false
      [ "$etrangers" = "0" ] && [ "$lignes" -gt 0 ] && ok=true
    else
      lignes=null
      etrangers=null
      ok=null
    fi
    details=$(jq -c --arg side "$side" --arg proxy "$proxy" --arg amont "$amont" --arg autre "$autre" \
      --argjson lignes "$lignes" --argjson etrangers "$etrangers" --argjson ok "$ok" \
      '. + [{side:$side, proxy:$proxy, upstream:$amont, foreign_container:$autre, log_lines:$lignes, foreign_hits:$etrangers, ok:$ok}]' <<<"$details")
    log "isolation d'alias $side : proxy=$proxy amont=$amont, mentions de $autre=$etrangers ($lignes lignes)"
  done
  jq -nc --argjson sides "$details" '{schema:"bench.alias-isolation.v1", sides:$sides, ok:([$sides[].ok] | all)}' \
    > "$OUT/alias-isolation.json"
  jq -e '.ok == true' "$OUT/alias-isolation.json" >/dev/null 2>&1 \
    || log "isolation d'alias : un proxy a vu l'autre moteur ou n'a rien servi (voir alias-isolation.json)"
}

# ---- oracle : attestation du délai, une chauffe, un essai, une relance -----
# R9 : le binaire de `b1_oracle` porte `SEARCH_TIMEOUT = 5 s` en dur et
# abandonne au premier dépassement, sans rapport. L'oracle livré doit donc être
# bâti à partir du patch de harnais qui porte ce délai à au moins
# `ORACLE_TIMEOUT_MIN_S`, et l'attestation émise à ce build (schéma, délai,
# empreinte du binaire) doit accompagner le binaire. Codes : 0 attesté (délai
# retenu dans `ORACLE_TIMEOUT_S`), 3 sans attestation, 1 attestation refusée.
oracle_attestation() {
  local schema delai empreinte reelle
  ORACLE_TIMEOUT_S=
  if [ ! -s "$ORACLE_ATTESTATION" ]; then
    log "oracle sans attestation : $ORACLE_ATTESTATION absent — le délai interne de b1_oracle n'est pas prouvé"
    return 3
  fi
  if [ ! -x "$ORACLE" ]; then
    log "oracle absent ou non exécutable : $ORACLE"
    return 1
  fi
  schema=$(jq -r '.schema // ""' "$ORACLE_ATTESTATION" 2>/dev/null || true)
  delai=$(jq -r '.search_timeout_s // 0' "$ORACLE_ATTESTATION" 2>/dev/null || true)
  empreinte=$(jq -r '.binary_sha256 // ""' "$ORACLE_ATTESTATION" 2>/dev/null || true)
  if [ "$schema" != "bench.oracle-patch.v1" ]; then
    log "attestation d'oracle illisible : schéma « $schema » au lieu de bench.oracle-patch.v1"
    return 1
  fi
  case "$delai" in
    ''|*[!0-9]*)
      log "attestation d'oracle illisible : search_timeout_s « $delai » n'est pas un entier"
      return 1 ;;
  esac
  if [ "$delai" -lt "$ORACLE_TIMEOUT_MIN_S" ]; then
    log "oracle non patché : search_timeout_s $delai s < $ORACLE_TIMEOUT_MIN_S s (binaire d'origine, 5 s en dur)"
    return 1
  fi
  reelle=$(sha256sum "$ORACLE" | cut -d' ' -f1)
  if [ "$empreinte" != "$reelle" ]; then
    log "attestation périmée : empreinte $empreinte, binaire $reelle"
    return 1
  fi
  ORACLE_TIMEOUT_S=$delai
  log "oracle attesté : délai ${delai}s, empreinte $reelle"
  return 0
}

# Rapport b1_oracle complet (toutes les requêtes jouées) portant des divergences.
oracle_complet() {
  [ -s "$1" ] || return 1
  jq -e '.schema == "surch.bench.b1_oracle.v1"
         and (.total_requests | type) == "number" and .total_requests > 0
         and (.divergence_count | type) == "number" and .divergence_count > 0
         and (.divergences | type) == "array"' "$1" >/dev/null 2>&1
}

# oracle-ties.mjs rejoue chaque requête divergente sur les deux moteurs et
# applique la règle owner 05/12 ; verdict.mjs lit oracle-ties.json pour C2.
oracle_departage() {
  local sortie=$1 rc=0 total ordre hors
  timeout "$T_PARITY" node "$B/oracle-ties.mjs" --oracle "$sortie" --replay "$REPLAY_FIXTURE" \
      --es-url "$ES_URL" --surch-url "$SURCH_URL" --out "$OUT/oracle-ties.json" \
      --timeout-s "${ORACLE_TIMEOUT_S:-120}" --quiet || rc=$?
  # analysis-b : « toutes couvertes » se lisait sur 50 divergences alors
  # qu'oracle-ties.mjs n'examine que les divergences d'ORDRE (11 sur 50 en B') ;
  # les autres (ordre msearch, bit de score, cardinalité) ne sont pas jugées ici.
  total=$(jq -r '.divergence_count // "?"' "$sortie" 2>/dev/null || echo '?')
  ordre=$(jq -r '.ordre_divergences // "?"' "$OUT/oracle-ties.json" 2>/dev/null || echo '?')
  hors='?'
  if [[ "$total" =~ ^[0-9]+$ ]] && [[ "$ordre" =~ ^[0-9]+$ ]]; then hors=$(( total - ordre )); fi
  case "$rc" in
    0) log "oracle-ties : $ordre divergence(s) d'ordre sur $total examinée(s), toutes à ex aequo près ; $hors divergence(s) hors de son champ NON examinée(s) ici (C2 les juge)" ;;
    1) log "oracle-ties : divergence(s) d'ordre NON couverte(s) par la règle ($ordre examinée(s) sur $total, $hors hors champ) — C2 tranchera" ;;
    124) log "oracle-ties.mjs : délai ${T_PARITY}s dépassé (rc=124), départage incomplet : C2 restera ouverte" ;;
    *) log "oracle-ties.mjs : outil en erreur (rc=$rc, pas un verdict de parité) : C2 restera ouverte" ;;
  esac
  return 0
}

# analysis-b : `|| log "écart"` confondait un écart constaté (rc 1) et un outil
# en erreur (rc 2, délai 124). `outil_rc <libellé> <rc> <preuve>` dit lequel.
outil_rc() {
  local libelle=$1 rc=$2 preuve=$3
  case "$rc" in
    0) log "$libelle : barrière tenue ($preuve)" ;;
    1) log "$libelle : écart constaté, barrière non tenue (voir $preuve)" ;;
    2) log "$libelle : outil en erreur (rc=2 : arguments ou lecture), aucun verdict de parité (voir $preuve)" ;;
    124) log "$libelle : délai dépassé (rc=124), capture incomplète (voir $preuve)" ;;
    *) log "$libelle : sortie rc=$rc, capture incomplète ou outil interrompu (voir $preuve)" ;;
  esac
  return 0
}

# R9 (suite) : on chauffe les deux moteurs (premier accès disque), on relance une
# fois, et un oracle interrompu s'écrit `oracle-aborted.json` (classe T) au lieu
# de rester indistinguable d'un oracle absent.
oracle_run() {
  local sortie=$OUT/oracle-${SCALE_LABEL:-auto}.json
  local essai rc=1
  if [ "$DRY" = "1" ]; then
    log "DRY oracle : attestation du délai, chauffe des deux moteurs, essai puis relance, classe T si interrompu → $(basename "$sortie")"
    return 0
  fi
  oracle_attestation || {
    log "oracle non attesté : il n'est pas lancé, aucun oracle-*.json n'est écrit, C2 restera ouverte"
    return 1
  }
  rm -f "$OUT/oracle-aborted.json" "$OUT/oracle-ties.json"
  for essai in 1 2; do
    rc=0
    rm -f "$sortie"
    timeout "$T_PARITY" "$ORACLE" --url-es "$ES_URL" --url-surch "$SURCH_URL" --skip-bootstrap --strict-hits \
        --mapping "$MAPPING" --slice "$SLICE" --replay "$REPLAY_FIXTURE" --out "$sortie" || rc=$?
    if [ "$rc" -eq 0 ]; then
      log "oracle : barrière tenue (essai $essai/2)"
      return 0
    fi
    # exec-rehearsal (L2) : b1_oracle sort aussi en 1 quand il a joué TOUTES
    # ses requêtes et trouvé des divergences (à 10 k : 17/17, 4 divergences
    # d'ordre d'ex aequo). Ce n'est pas un oracle interrompu : avant, run-b
    # écrivait oracle-aborted.json (classe T, « relance à faire ») et
    # n'appelait jamais oracle-ties.mjs, si bien que la règle à ex aequo près
    # (owner 05/12) n'était jamais appliquée à l'oracle. Rapport complet =
    # départage, pas de relance.
    if oracle_complet "$sortie"; then
      log "oracle : rapport complet, $(jq -r '.divergence_count' "$sortie") divergence(s) (essai $essai/2) : départage à ex aequo près"
      oracle_departage "$sortie"
      return 0
    fi
    log "oracle : essai $essai/2 en échec (rc=$rc)"
    if [ "$essai" -eq 1 ]; then
      warm_up "$ES_URL" "$INDEX"
      warm_up "$SURCH_URL" "$INDEX"
    fi
  done
  jq -nc --argjson rc "$rc" --argjson essais 2 \
    '{schema:"bench.oracle-aborted.v1", class:"T", rc:$rc, essais:$essais, raison:"barrière oracle non tenue après une passe de chauffe des deux moteurs puis une relance"}' \
    > "$OUT/oracle-aborted.json"
  log "oracle interrompu : classé T (oracle-aborted.json), C2 restera ouverte"
  return 1
}

# ---- S3 : snapshot et restauration -----------------------------------------
s3_repo_body() {
  local ro=$1 path=${2:-$S3_SNAP_PATH}
  jq -nc --arg b "$S3_BUCKET" --arg e "$S3_ENDPOINT" --arg r "$S3_REGION" --arg p "$path" --argjson ro "$ro" \
    '{type:"s3",settings:{bucket:$b,endpoint:$e,region:$r,base_path:$p,readonly:$ro}}'
}

# ES 8.6.1 built-in repository-s3 config (matches deploy/k8s/overlays/prod/elasticsearch.prod.yaml
# and packages/deces-infra/Makefile:51-160).
es_s3_repo_body() {
  local ro=$1 path=${2:-$S3_SNAP_PATH}
  local proto=https ep=${S3_ENDPOINT}
  case "$ep" in
    http://*) proto=http; ep=${ep#http://} ;;
    https://*) proto=https; ep=${ep#https://} ;;
  esac
  ep=${ep%%/*}
  jq -nc --arg b "$S3_BUCKET" --arg e "$ep" --arg proto "$proto" --arg r "$S3_REGION" --arg p "$path" --argjson ro "$ro" \
    '{type:"s3",settings:{bucket:$b,client:"default",region:$r,endpoint:$e,base_path:$p,path_style_access:true,protocol:$proto,readonly:$ro}}'
}

es_prepare_s3_keystore() {
  local vol=${1:-${ES_CONFIG_VOLUME:-${ES_NAME}-config}}
  local envfile=${S3_ENV_FILE:-/etc/bench/s3.env}
  local tmp_env=$RUN/.es-s3-creds.env
  if [ "$DRY" = "1" ]; then
    log "DRY es_prepare_s3_keystore: volume=$vol (fresh elasticsearch.keystore + s3.client.default.{access_key,secret_key} via --stdin --force)"
    return 0
  fi
  [ -s "$envfile" ] || die "es_prepare_s3_keystore: S3 env file absent: $envfile"
  ( umask 077
    # shellcheck disable=SC1090
    . "$envfile"
    [ -n "${BENCH_S3_ACCESS_KEY:-}" ] && [ -n "${BENCH_S3_SECRET_KEY:-}" ] \
      || exit 1
    printf 'STORAGE_ACCESS_KEY=%s\nSTORAGE_SECRET_KEY=%s\n' \
      "$BENCH_S3_ACCESS_KEY" "$BENCH_S3_SECRET_KEY" > "$tmp_env"
  ) || die "es_prepare_s3_keystore: S3 credentials absent from $envfile"
  chmod 600 "$tmp_env"
  run docker volume create "$vol" >/dev/null
  local rc=0
  timeout 120 docker run --rm --pull=never --user 0:0 \
    --env-file "$tmp_env" \
    -v "$vol:/elastic-config" \
    --entrypoint sh "$ES_IMAGE" -c '
      set -eu
      cp -R /usr/share/elasticsearch/config/. /elastic-config/
      rm -f /elastic-config/elasticsearch.keystore
      ES_PATH_CONF=/elastic-config bin/elasticsearch-keystore create
      printf "%s\n" "$STORAGE_ACCESS_KEY" | ES_PATH_CONF=/elastic-config bin/elasticsearch-keystore add --stdin --force s3.client.default.access_key
      printf "%s\n" "$STORAGE_SECRET_KEY" | ES_PATH_CONF=/elastic-config bin/elasticsearch-keystore add --stdin --force s3.client.default.secret_key
      chown -R 1000:0 /elastic-config
      chmod 660 /elastic-config/elasticsearch.keystore
    ' >/dev/null || rc=$?
  rm -f -- "$tmp_env"
  [ "$rc" -eq 0 ] || die "es_prepare_s3_keystore failed (rc=$rc)"
  ES_CONFIG_VOLUME=$vol
  log "ES S3 keystore prepared in volume $vol (keys injected via stdin, env file removed)"
}

es_cleanup_s3_keystore() {
  local vol=${1:-${ES_CONFIG_VOLUME:-}}
  if [ -n "$vol" ] && [ "$DRY" != "1" ]; then
    docker volume rm -f "$vol" >/dev/null 2>&1 || true
    [ "$vol" = "${ES_CONFIG_VOLUME:-}" ] && ES_CONFIG_VOLUME=
  fi
}

snapshot_es() {
  local repo=${ES_SNAP_REPO:-campaigndepot}
  local snap=${1:-$SNAP_NAME}
  local path=${2:-$S3_SNAP_PATH}
  phase es-snapshot
  if [ "$DRY" = "1" ]; then log "DRY snapshot ES vers s3://…/$path (repo=$repo, snap=$snap)"; return 0; fi
  [ "$S3_ON" = "1" ] || { log "snapshot ES sauté : S3 désactivé"; return 0; }
  printf '%s' "$(es_s3_repo_body false "$path")" > "$RUN/.es-s3repo.json"
  local reg_ok=0 try
  for try in $(seq 1 15); do
    if timeout 60 curl -fsS -XPUT "$ES_URL/_snapshot/$repo" -H 'content-type: application/json' \
        --data-binary @"$RUN/.es-s3repo.json" | grep -q '"acknowledged":true'; then
      reg_ok=1; break
    fi
    sleep 2
  done
  rm -f "$RUN/.es-s3repo.json"
  [ "$reg_ok" = 1 ] || die "ES : dépôt de snapshot refusé ($repo)"
  # Freeze index as in deces-infra/Makefile elasticsearch-freeze
  timeout 60 curl -fsS -XPUT "$ES_URL/$INDEX/_settings" -H 'content-type: application/json' \
    -d '{"index":{"blocks.write":true}}' | grep -q '"acknowledged":true' \
    || die "ES : freeze de l'index $INDEX en échec"
  local del_status
  del_status=$(timeout 60 curl -s -o /dev/null -w '%{http_code}' -XDELETE "$ES_URL/_snapshot/$repo/$snap" || echo 000)
  if [ "$del_status" != "200" ] && [ "$del_status" != "404" ]; then
    die "ES : suppression de l'ancien snapshot $snap en échec (HTTP $del_status)"
  fi
  local t0 t1 deadline state body
  t0=$(now_ms)
  timeout 120 curl -fsS -XPUT "$ES_URL/_snapshot/$repo/$snap" -H 'content-type: application/json' \
    -d "{\"indices\":\"$INDEX\",\"ignore_unavailable\":true,\"include_global_state\":false}" \
    | grep -q '"accepted":true' || die "ES : création du snapshot $snap refusée"
  deadline=$(( $(date -u +%s) + T_SNAP ))
  while :; do
    body=$(timeout 60 curl -fsS "$ES_URL/_snapshot/$repo/$snap" 2>/dev/null || echo '{}')
    state=$(jq -r '.snapshots[0].state // empty' <<< "$body" 2>/dev/null || echo "")
    if [ "$state" = "SUCCESS" ]; then
      printf '%s\n' "$body" > "$OUT/snapshot.json"
      break
    fi
    case "$state" in
      FAILED|PARTIAL|INCOMPATIBLE) die "ES : snapshot $snap terminé en $state" ;;
    esac
    if [ "$(date -u +%s)" -ge "$deadline" ]; then
      die "ES : snapshot $snap timeout après ${T_SNAP}s (state=${state:-unknown})"
    fi
    sleep 2
  done
  t1=$(now_ms)
  local bytes
  bytes=$(jq '[.snapshots[].stats.total.size_in_bytes // 0] | add // 0' "$OUT/snapshot.json" 2>/dev/null || echo 0)
  jq -nc --argjson ms "$(( t1 - t0 ))" --argjson bytes "${bytes:-0}" --arg index "$INDEX" \
    --arg name "$snap" --arg base "$path" --arg repo "$repo" \
    '{engine:"es", repo:$repo, index:$index, snapshot:$name, base_path:$base, bytes:$bytes,
      wall_s:((($ms / 1000) * 10 | round) / 10), snapshot_ms:$ms}' \
    > "$OUT/snapshot-timing.json"
  log "snapshot ES : $(( (t1 - t0) / 1000 ))s, ${bytes:-?} octets"
}

restore_es() {
  local repo=${ES_SNAP_REPO:-campaigndepot}
  local snap=${1:-$SNAP_NAME}
  local path=${2:-$S3_SNAP_PATH}
  phase es-restore
  if [ "$DRY" = "1" ]; then log "DRY restauration ES depuis s3://…/$path (repo=$repo, snap=$snap)"; return 0; fi
  [ "$S3_ON" = "1" ] || die "restauration ES impossible : S3 désactivé"
  printf '%s' "$(es_s3_repo_body true "$path")" > "$RUN/.es-s3repo.json"
  local reg_ok=0 try
  for try in $(seq 1 15); do
    if timeout 60 curl -fsS -XPUT "$ES_URL/_snapshot/$repo" -H 'content-type: application/json' \
        --data-binary @"$RUN/.es-s3repo.json" | grep -q '"acknowledged":true'; then
      reg_ok=1; break
    fi
    sleep 2
  done
  rm -f "$RUN/.es-s3repo.json"
  [ "$reg_ok" = 1 ] || die "ES : dépôt de snapshot (lecture) refusé ($repo)"
  local del_status
  del_status=$(timeout 60 curl -s -o /dev/null -w '%{http_code}' -XDELETE "$ES_URL/$INDEX" || echo 000)
  if [ "$del_status" != "200" ] && [ "$del_status" != "404" ]; then
    log "ES : DELETE /$INDEX HTTP $del_status (poursuite)"
  fi
  local r0 t_restore probe_start first_ms t_total count
  r0=$(now_ms)
  timeout "$T_RESTORE" curl -fsS -XPOST "$ES_URL/_snapshot/$repo/$snap/_restore?wait_for_completion=true" \
    -H 'content-type: application/json' \
    -d "{\"indices\":\"$INDEX\",\"ignore_unavailable\":true,\"include_global_state\":false}" \
    > "$OUT/restore.json" || die "ES : restauration de $snap en échec"
  t_restore=$(( $(now_ms) - r0 ))
  timeout 120 curl -fsS "$ES_URL/_cluster/health/$INDEX?wait_for_status=yellow&timeout=60s" >/dev/null || true
  probe_start=$(now_ms)
  timeout 600 curl -fsS -XPOST "$ES_URL/$INDEX/_search" -H 'content-type: application/json' \
    -d '{"query":{"match":{"NOM":"MARTIN"}},"size":1}' > /dev/null || die "ES : première requête sur l'index restauré en échec"
  first_ms=$(( $(now_ms) - probe_start ))
  t_total=$(( t_restore + first_ms ))
  count=$(count_of "$ES_URL" "$INDEX")
  jq -nc --arg index "$INDEX" --arg count "$count" --argjson expected "$EXPECT_COUNT" \
    --argjson wall_ms "$t_restore" --argjson first_ms "$first_ms" --argjson total_ms "$t_total" \
    '{schema:"bench.restore.v1", engine:"es", index:$index, count:($count|tonumber?), expected:$expected,
      wall_s:((($wall_ms/1000)*10|round)/10), first_query_ms:$first_ms, total_s:((($total_ms/1000)*10|round)/10)}' \
    > "$OUT/restore-timing.json"
  jq -nc --arg engine "es" --arg when restore --arg count "$count" --argjson expected "$EXPECT_COUNT" \
    '{engine:$engine, when:$when, count:($count|tonumber?), expected:$expected}' >> "$OUT/counts.jsonl"
  log "restauration ES : $(( t_restore / 1000 ))s, _count=$count, première requête à $(( first_ms / 1000 ))s"
}

snapshot_surch() {
  phase surch-snapshot
  if [ "$DRY" = "1" ]; then log "DRY snapshot surch vers s3://…/$S3_SNAP_PATH"; return 0; fi
  [ "$S3_ON" = "1" ] || { log "snapshot sauté : S3 désactivé"; return 0; }
  printf '%s' "$(s3_repo_body false)" > "$RUN/.s3repo.json"
  timeout "$T_SNAP" curl -fsS -XPUT "$SURCH_URL/_snapshot/campaigndepot" -H 'content-type: application/json' \
    --data-binary @"$RUN/.s3repo.json" > /dev/null || die "surch : dépôt de snapshot refusé"
  rm -f "$RUN/.s3repo.json"
  local t0 t1
  t0=$(now_ms)
  timeout "$T_SNAP" curl -fsS -XPUT "$SURCH_URL/_snapshot/campaigndepot/$SNAP_NAME?wait_for_completion=true" \
    -H 'content-type: application/json' \
    -d "{\"indices\":\"$INDEX\",\"include_global_state\":false}" > "$OUT/snapshot.json" \
    || die "surch : snapshot en échec"
  t1=$(now_ms)
  local bytes
  bytes=$(timeout 120 curl -fsS "$SURCH_URL/_snapshot/campaigndepot/$SNAP_NAME" 2>/dev/null \
    | jq '[.snapshots[].stats.total.size_in_bytes] | add // 0' 2>/dev/null || echo 0)
  # analysis-b : `wall_s: (x) / 10` (opérateur hors parenthèses dans une valeur
  # d'objet) passe en jq 1.8.1 (station) et sort en 3 en jq 1.7.1 (VM) : le
  # snapshot de B' a réussi, son relevé est mort là. Valeurs entre parenthèses.
  jq -nc --argjson ms "$(( t1 - t0 ))" --argjson bytes "${bytes:-0}" --arg index "$INDEX" \
    --arg name "$SNAP_NAME" --arg base "$S3_SNAP_PATH" \
    '{index:$index, snapshot:$name, base_path:$base, bytes:$bytes, wall_s:((($ms / 1000) * 10 | round) / 10), snapshot_ms:$ms}' \
    > "$OUT/snapshot-timing.json"
  log "snapshot : $(( (t1 - t0) / 1000 ))s, ${bytes:-?} octets"
}

# Corps du _restore : renommage seulement si l'index restauré change de nom.
restore_body() {
  if [ "$RESTORED" = "$INDEX" ]; then
    jq -nc --arg i "$INDEX" '{indices:$i, include_global_state:false, index_settings:{"index.number_of_replicas":0}}'
  else
    jq -nc --arg i "$INDEX" --arg r "$RESTORED" \
      '{indices:$i, include_global_state:false, rename_pattern:("^" + $i + "$"), rename_replacement:$r, index_settings:{"index.number_of_replicas":0}}'
  fi
}

restore_surch() {
  phase surch-restore
  if [ "$DRY" = "1" ]; then log "DRY restauration vers $RESTORED dans $RESTORED_NAME"; return 0; fi
  [ "$S3_ON" = "1" ] || die "restauration impossible : S3 désactivé (pas de dépôt à relire)"
  start_surch "$RESTORED_NAME" "$RESTORED_VOLUME" "$RESTORED_PORT" "$CPUSET_SURCH"
  printf '%s' "$(s3_repo_body true)" > "$RUN/.s3repo.json"
  timeout 300 curl -fsS -XPUT "$RESTORED_URL/_snapshot/campaigndepot" -H 'content-type: application/json' \
    --data-binary @"$RUN/.s3repo.json" > /dev/null || die "dépôt de snapshot (lecture) refusé"
  rm -f "$RUN/.s3repo.json"
  local r0 t_restore
  r0=$(now_ms)
  timeout "$T_RESTORE" curl -fsS -XPOST "$RESTORED_URL/_snapshot/campaigndepot/$SNAP_NAME/_restore?wait_for_completion=true" \
    -H 'content-type: application/json' \
    -d "$(restore_body)" \
    > "$OUT/restore.json" || die "restauration en échec"
  t_restore=$(( $(now_ms) - r0 ))
  # Première requête : elle mesure la fin du dégel, donc elle suit la
  # restauration dans le délai de C4 (restauration + première requête ≤ 30 min).
  local probe="$RESTORED_URL/$RESTORED/_search" probe_start cache_before cache=null
  if [ "${RUN_H:-0}" = 1 ]; then
    probe+='?request_cache=false'
    cache_before=$(node "$B/h-legs.mjs" restore-cache "$RESTORED_URL" "$RESTORED")
  fi
  probe_start=$(now_ms)
  timeout 600 curl -fsS -XPOST "$probe" -H 'content-type: application/json' \
    -d '{"query":{"match":{"NOM":"MARTIN"}},"size":1}' > /dev/null || die "première requête sur l'index restauré en échec"
  local t_total first_ms count
  first_ms=$(( $(now_ms) - probe_start ))
  t_total=$(( t_restore + first_ms ))
  if [ "${RUN_H:-0}" = 1 ]; then
    cache=$(node "$B/h-legs.mjs" restore-cache "$RESTORED_URL" "$RESTORED" "$cache_before")
    if [ "$(jq -r '.valid' <<< "$cache")" != true ]; then G_MARKER=PARTIAL; fi
  fi
  count=$(count_of "$RESTORED_URL" "$RESTORED")
  jq -nc --arg index "$RESTORED" --arg count "$count" --argjson expected "$EXPECT_COUNT" \
    --argjson wall_ms "$t_restore" --argjson first_ms "$first_ms" --argjson total_ms "$t_total" \
    --argjson cache "$cache" \
    '{schema:"bench.restore.v1", index:$index, count:($count|tonumber?), expected:$expected,
      wall_s:((($wall_ms/1000)*10|round)/10), first_query_ms:$first_ms, total_s:((($total_ms/1000)*10|round)/10)}
      + (if $cache == null then {} else {cache:$cache} end)' \
    > "$OUT/restore-timing.json"
  jq -nc --arg engine "surch-restored" --arg when restore --arg count "$count" --argjson expected "$EXPECT_COUNT" \
    '{engine:$engine, when:$when, count:($count|tonumber?), expected:$expected}' >> "$OUT/counts.jsonl"
  log "restauration : $(( t_restore / 1000 ))s, _count=$count, première requête à $(( first_ms / 1000 ))s"
}

# ---- étranglement : le cap le plus serré que CHAQUE moteur tient -----------
# P3 « besoin contre besoin » (owner du 05/12) : la mémoire ne se compare plus
# d'`anon` à `anon` mais de plancher à plancher — le plus petit cap avec lequel
# chaque moteur sert la charge SANS erreur. Les deux moteurs sont donc étouffés,
# sinon le rapport des planchers ne veut rien dire.
#
# Le palier du cap de service (4608 MiB) est démontré par la jambe de charge qui
# vient de tourner : il est écrit en tête de fichier, marqué `from: load-leg`.
# review-fix3 F10(a) : protocole de run-a porté sur la VM B. L'ancien
# `docker update` du cap sur le conteneur vivant gardait le tas ES à 2304m : à
# 2048 MiB et en dessous le tas dépassait le cap (échec par construction), et
# la mémoire anonyme bâtie pendant l'ingestion restait en place. Désormais,
# chaque palier relance le conteneur sur son volume avec le cap du palier et,
# pour ES, un tas = cap/2 ; _count est relu après le redémarrage (F6) ; la
# charge est le même sous-ensemble déterministe que sur A ; un délai dépassé est
# `slow` (F3), jamais `fail` ni `pass` ; la cause d'arrêt est inscrite.
T_READY=${T_READY:-240}
SQUEEZE_MIN_TIMEOUT_S=${SQUEEZE_MIN_TIMEOUT_S:-600}
SQUEEZE_SET_STRIDE=${SQUEEZE_SET_STRIDE:-5}

squeeze_replay() {
  # Sous-ensemble déterministe : jeux dont le suffixe `#k` est multiple de
  # SQUEEZE_SET_STRIDE (même règle que run-a.sh). Les deux moteurs reçoivent le
  # même fichier.
  local dst=$OUT/squeeze-replay.json
  if [ -s "$dst" ]; then printf '%s\n' "$dst"; return 0; fi
  [ -s "$LOAD" ] || return 1
  jq --argjson stride "$SQUEEZE_SET_STRIDE" '
    .requests |= map(select((.name | capture("#(?<k>[0-9]+)$").k | tonumber) % $stride == 0))
  ' "$LOAD" > "$dst.part" || return 1
  if [ "$(jq '.requests | length' "$dst.part" 2>/dev/null || echo 0)" = 0 ]; then rm -f "$dst.part"; return 1; fi
  mv "$dst.part" "$dst"
  printf '%s\n' "$dst"
}

squeeze_timeout_s() {
  # 2,5 × la durée estimée des passes de la charge réduite (3 passes de
  # recherche, 2 de lien), jamais moins de SQUEEZE_MIN_TIMEOUT_S — même règle
  # que run-a.sh, estimée depuis la jambe de charge mesurée.
  local report=$1 replay=$2 frac num denom search_pass=0 link_pass=0 est=0 t
  if [ -s "$report" ]; then
    search_pass=$(jq -r '((.search.wall_ms // 0) / ((.rounds // 1) | if . < 1 then 1 else . end)) | floor' "$report" 2>/dev/null || echo 0)
    link_pass=$(jq -r '((.link.wall_ms // 0) / ((.rounds // 1) | if . < 1 then 1 else . end)) | floor' "$report" 2>/dev/null || echo 0)
  fi
  num=$(jq -r '[.requests[] | select(.request.body != null)] | length' "$replay" 2>/dev/null || echo 0)
  denom=$(jq -r '[.requests[] | select(.request.body != null)] | length' "$LOAD" 2>/dev/null || echo 0)
  if [ "${denom:-0}" -gt 0 ]; then frac=$(( (num * 100) / denom )); else frac=100; fi
  est=$(( (3 * search_pass + 2 * link_pass) * frac / 100 / 1000 ))
  t=$(( est * 5 / 2 ))
  [ "$t" -lt "$SQUEEZE_MIN_TIMEOUT_S" ] && t=$SQUEEZE_MIN_TIMEOUT_S
  printf '%s\n' "$t"
}

squeeze_wait_ready() {
  # squeeze_wait_ready <conteneur> <url> <secondes> : 0 prêt, 1 délai, 2 OOM au
  # démarrage, 3 conteneur mort. Jamais `die` : un palier qui ne démarre pas
  # est un résultat (fail), pas une panne du runner.
  local name=$1 url=$2 limit=$3 i state
  for i in $(seq 1 "$limit"); do
    if timeout 15 curl -fsS "$url/_cluster/health?wait_for_status=yellow&timeout=5s" >/dev/null 2>&1; then return 0; fi
    state=$(docker inspect -f '{{.State.Running}} {{.State.OOMKilled}}' "$name" 2>/dev/null || echo "false false")
    case "$state" in
      *" true") return 2 ;;
      false*) return 3 ;;
    esac
    sleep 1
  done
  return 1
}

# `squeeze_start_capped <moteur> <cap_mib>` : même conteneur, même volume, même
# port, même cpuset ; seuls le cap (et pour ES le tas = cap/2) changent.
squeeze_start_capped() {
  local moteur=$1 cap=$2
  if [ "$moteur" = es ]; then
    es_docker_run "${cap}m" "$(( cap / 2 ))m" >/dev/null
  else
    surch_docker_run "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" "${cap}m" >/dev/null
  fi
}

squeeze_engine() {
  local moteur=$1 name=$2 url=$3 index=$4
  local jsonl=$OUT/squeeze-$moteur.jsonl report=$OUT/squeeze-$moteur.json
  : > "$jsonl"
  if [ "$DRY" = "1" ]; then
    log "DRY étouffement $moteur : palier $(( ${MEM_ENGINE%m} )) MiB (jambe de charge) puis $SQUEEZE (redémarrage par palier, tas ES = cap/2)"
    return 0
  fi
  local cap erreurs mib status oom ready rc2 wall start_s count_now tmo replay stopped_by=grid_end
  local paliers=$SQUEEZE
  SQUEEZE_RESTARTED=0
  if [ "${DEFER_SQUEEZE:-0}" = "1" ]; then
    paliers=
    stopped_by=deferred
    log "étouffement $moteur : sauté (ingestion trop longue), seul le palier de la jambe de charge est écrit"
  fi
  cap=${MEM_ENGINE%m}
  erreurs=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$OUT/load-$moteur.json" 2>/dev/null || echo null)
  [ -n "$erreurs" ] || erreurs=null
  oom=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo unknown)
  if [ "$erreurs" = "0" ] && [ "$oom" != "true" ]; then status=pass; else status=fail; fi
  jq -nc --argjson cap "$cap" --argjson heap "$(( cap / 2 ))" --arg status "$status" \
    --argjson errors "$erreurs" --arg oom "$oom" \
    '{cap_mib:$cap, heap_mib:$heap, status:$status, errors:$errors, oom_killed:($oom=="true"),
      wall_s:null, driver_timeout_s:null, from:"load-leg"}' >> "$jsonl"
  # W1-07 : si le cap de service lui-même échoue, aucun palier plus bas ne peut
  # être un plancher : pas de descente.
  if [ "$status" != pass ] && [ -n "$paliers" ]; then
    log "étouffement $moteur : la jambe de charge au cap de service a des erreurs, descente sautée (plancher : aucun)"
    paliers=
    stopped_by=serve_cap_fail
  fi
  replay=$(squeeze_replay) || replay=$LOAD
  tmo=$(squeeze_timeout_s "$OUT/load-$moteur.json" "$replay")
  # F5 : un palier ne démarre que s'il peut finir sans entamer ce qui suit
  # (jambe cache-on, jambe ES si on étouffe surch, snapshot/restauration/charge
  # restaurée si S3, emballage).
  local need reserve
  need=$(( T_READY + tmo + 60 ))
  reserve=$(( 3 * T_PACK + T_LOAD ))
  [ "$moteur" = surch ] && phase_enabled es-load && reserve=$(( reserve + T_LOAD ))
  if [ "$S3_ON" = 1 ] && phase_enabled surch-restore; then reserve=$(( reserve + T_SNAP + T_RESTORE + T_LOAD )); fi
  log "étouffement $moteur : échelle [$paliers] MiB, charge $(basename "$replay"), délai pilote ${tmo}s, réserve ${reserve}s"
  for mib in $paliers; do
    if ! budget_left $(( need + reserve )); then
      log "étouffement $moteur : échéance trop proche pour ${mib}MiB (palier ${need}s + réserve ${reserve}s)"
      stopped_by=deadline
      break
    fi
    phase "squeeze-$moteur-$mib"
    # exec-rehearsal §8 : le palier entier est une transition déclarée (écarts
    # d'échantillonnage rapportés, pas comptés) ; son redémarrage aussi.
    transition_begin squeeze "$name" "squeeze-$moteur-$mib"
    status=fail; erreurs=null; oom=false; count_now=null; start_s=$(date -u +%s)
    SQUEEZE_RESTARTED=1
    transition_begin restart "$name" "palier $mib MiB $name"
    # exec-rehearsal (L2) : le tas n'est inscrit que pour ES (surch n'en a pas).
    log "étouffement $moteur : palier ${mib}MiB$( [ "$moteur" = es ] && printf ' (tas ES %sm)' "$(( mib / 2 ))" ) — redémarrage du conteneur"
    if squeeze_start_capped "$moteur" "$mib"; then
      ready=0; squeeze_wait_ready "$name" "$url" "$T_READY" || ready=$?
      transition_end restart "$name"
      if [ "$ready" = 0 ]; then
        count_now=$(count_of "$url" "$index")
        if ! [[ "$count_now" =~ ^[0-9]+$ ]] || [ "$count_now" != "$EXPECT_COUNT" ]; then
          status=invalid
          log "étouffement $moteur : ${mib}MiB — _count=${count_now} après redémarrage (attendu $EXPECT_COUNT) : palier invalide"
        else
          [ "$moteur" = surch ] && { surch_conditions_record "$name"; ordered_sort_snapshot "$url" "surch-squeeze-$mib" before; }
          rc2=0
          PASS_PROBE=$([ "$moteur" = surch ] && echo surch || echo es) timeout "$tmo" tsx "$DRIVER" \
              --url "$url" --replay "$replay" --index "$index" --out "$OUT/squeeze-$moteur-$mib.json" \
              --concurrency "$LOAD_CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds 1 || rc2=$?
          [ "$moteur" = surch ] && ordered_sort_snapshot "$url" "surch-squeeze-$mib" after
          erreurs=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$OUT/squeeze-$moteur-$mib.json" 2>/dev/null || echo null)
          [ -n "$erreurs" ] || erreurs=null
          oom=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo unknown)
          if [ "$rc2" = 124 ] || { [ "$rc2" = 137 ] && [ "$oom" != "true" ]; }; then
            status=slow
          elif [ "$rc2" = 0 ] && [ "$erreurs" = "0" ] && [ "$oom" != "true" ]; then
            status=pass
          else
            status=fail
          fi
        fi
      else
        oom=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo unknown)
        [ "$ready" = 2 ] && oom=true
        log "étouffement $moteur : ${mib}MiB — le moteur ne démarre pas (état $ready, OOMKilled=$oom)"
      fi
    else
      transition_end restart "$name"
      log "étouffement $moteur : ${mib}MiB — conteneur refusé par docker"
    fi
    wall=$(( $(date -u +%s) - start_s ))
    jq -nc --argjson cap "$mib" --argjson heap "$(( mib / 2 ))" --arg status "$status" \
      --argjson errors "$(printf '%s' "${erreurs:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
      --arg oom "$oom" --argjson wall "$wall" --argjson timeout "$tmo" \
      --argjson count "$(printf '%s' "${count_now:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
      --argjson expected "$EXPECT_COUNT" \
      '{cap_mib:$cap, heap_mib:$heap, status:$status, errors:$errors, oom_killed:($oom=="true"), wall_s:$wall,
        driver_timeout_s:$timeout, count:$count, expected:$expected, from:"squeeze"}' >> "$jsonl"
    log "étouffement $moteur ${mib}MiB → $status (erreurs ${erreurs:-?}, OOM $oom, _count ${count_now}, ${wall}s)"
    transition_end squeeze "$name"
    if [ "$status" != pass ]; then stopped_by=$status; break; fi
  done
  local ladder_json
  ladder_json=$(printf '%s\n' $SQUEEZE | jq -R 'tonumber' | jq -s -c . 2>/dev/null || echo '[]')
  jq -s --arg engine "$moteur" --argjson ladder "$ladder_json" --arg stopped "$stopped_by" \
     --arg at "$(date -u +%FT%TZ)" --arg replay "$(basename "$replay")" --argjson tmo "$tmo" \
    '{schema:"campaign-v1/squeeze", engine:$engine, at:$at, ladder_mib:$ladder, replay:$replay,
      driver_timeout_s:$tmo, steps:.,
      floor_mib:([.[] | select(.status == "pass") | .cap_mib] | min // null),
      tested_min_mib:([.[].cap_mib] | min // null),
      stopped_by:$stopped,
      protocol:"restart per step on the same volume, ES heap = cap/2, _count re-read, same replay subset as VM A (review-fix3 F10a)",
      floor_rule:"lowest cap with status=pass; a floor only when stopped_by is fail, slow or grid_end (review-fix3 F3), else an upper bound"}' \
    "$jsonl" > "$report" 2>/dev/null \
    || echo '{"schema":"campaign-v1/squeeze","steps":[],"floor_mib":null,"stopped_by":"write_error"}' > "$report"
  rm -f "$jsonl"
  log "étouffement $moteur : plancher $(jq -r '.floor_mib // "aucun"' "$report" 2>/dev/null) MiB, arrêt : $stopped_by (voir squeeze-$moteur.json)"
}

# Après l'échelle, le moteur est relancé au cap de SERVICE (tas ES_HEAP) : la
# jambe suivante doit mesurer le moteur au cap du plan, pas au dernier palier.
# Le conteneur n'est relancé que si un palier l'a remplacé.
restore_cap() {
  local name=$1
  [ "$DRY" = "1" ] && { log "DRY cap rendu à $MEM_ENGINE sur $name (relance si un palier a tourné)"; return 0; }
  [ "${SQUEEZE_RESTARTED:-0}" = 1 ] || return 0
  transition_begin restart "$name" "cap de service $name"
  if [ "$name" = "$ES_NAME" ]; then
    es_docker_run "$MEM_ENGINE" "$ES_HEAP" >/dev/null
    wait_http "$ES_URL" "$ES_NAME" 300
  else
    surch_docker_run "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" "$MEM_ENGINE" >/dev/null
    wait_http "$SURCH_URL" "$SURCH_NAME" 300
    surch_conditions_record "$SURCH_NAME"
  fi
  transition_end restart "$name"
  record_caps "$name" "$name-service"
  SQUEEZE_RESTARTED=0
}

# ---- preuves ---------------------------------------------------------------
collect_evidence() {
  phase preuves
  if [ "$DRY" = "1" ]; then log "DRY preuves"; return 0; fi
  # counts.json : le relevé ligne à ligne devient le contrat que lit verdict.mjs.
  if [ -s "$OUT/counts.jsonl" ]; then
    jq -s '{schema:"bench.counts.v1", checks:.}' "$OUT/counts.jsonl" > "$OUT/counts.json" 2>/dev/null \
      || echo '{"schema":"bench.counts.v1","checks":[]}' > "$OUT/counts.json"
    rm -f "$OUT/counts.jsonl"
  else
    echo '{"schema":"bench.counts.v1","checks":[]}' > "$OUT/counts.json"
  fi
  # R20 : le biais de cache de requête, jambe par jambe (mesurée / informative).
  if [ -s "$OUT/cache-stats.jsonl" ]; then
    jq -s '{schema:"bench.cache-stats.v1", legs:.,
            measured: ([.[] | select(.measured == true)] | length),
            informative: ([.[] | select(.measured == false)] | length)}' \
      "$OUT/cache-stats.jsonl" > "$OUT/cache-stats.json" 2>/dev/null \
      || echo '{"schema":"bench.cache-stats.v1","legs":[]}' > "$OUT/cache-stats.json"
    rm -f "$OUT/cache-stats.jsonl"
  else
    echo '{"schema":"bench.cache-stats.v1","legs":[]}' > "$OUT/cache-stats.json"
  fi
  if [ -s "$OUT/caps.jsonl" ]; then
    jq -s 'group_by(.label) | map(.[-1]) | {containers: ., mem_limit_requested: "'"$MEM_ENGINE"'", cpuset_es: "'"$CPUSET_ES"'", cpuset_surch: "'"$CPUSET_SURCH"'"}' \
      "$OUT/caps.jsonl" > "$OUT/caps.json" 2>/dev/null || echo '{}' > "$OUT/caps.json"
  else
    echo '{}' > "$OUT/caps.json"
  fi
  # fix3, tâches 2 et 4 : compteur du tri ordonné par jambe, image mesurée.
  ordered_sort_summary || true
  surch_image_record || true
  # review-fix3 F2 : horodatage ISO, pour que verdict.mjs rattache chaque ligne
  # à sa phase (un OOM de palier d'étranglement est rapporté, pas compté).
  { timeout 60 dmesg --time-format=iso 2>/dev/null || timeout 60 dmesg 2>/dev/null; } \
    | grep -iE 'out of memory|oom-kill|killed process' > "$OUT/dmesg-oom.txt" 2>/dev/null || true
  { df -h; df -h "$OUT"; } > "$OUT/df.txt" 2>&1 || true
  {
    echo "host: $(hostname -s 2>/dev/null || hostname)"
    echo "at: $(date -u +%FT%TZ)"
    echo "kernel: $(uname -r)"
    echo "cpus: $(nproc 2>/dev/null || echo unknown)"
    echo "docker: $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)"
    echo "node: $(node --version 2>/dev/null || echo unknown)"
    echo "zstd: $(zstd --version 2>/dev/null | head -1 || echo unknown)"
    echo "es image: $ES_IMAGE $(docker image inspect -f '{{.Id}}' "$ES_IMAGE" 2>/dev/null || echo absent)"
    echo "surch image: $SURCH_IMAGE $(docker image inspect -f '{{.Id}}' "$SURCH_IMAGE" 2>/dev/null || echo absent) (pin $(jq -r '.surch.pinnedDigest // .surch.digest // "absent"' "$IN/manifest.json" 2>/dev/null || echo absent), voir surch-image.json)"
    if [ "${RUN_J:-0}" = 1 ]; then
      echo "surch toggles: SURCH_FUZZY_UNION/SURCH_ORDERED_SORT unset, SURCH_SOURCE_FETCH_PROFILE* unset, SURCH_PHASE_METRICS* unset (stripped from runner env: ${SURCH_TOGGLES_STRIPPED:-none})"
    else
      echo "surch toggles: SURCH_FUZZY_UNION/SURCH_ORDERED_SORT unset, SURCH_SOURCE_FETCH_PROFILE* unset (stripped from runner env: ${SURCH_TOGGLES_STRIPPED:-none})"
    fi
    echo "snapshot: campaigndepot/$SNAP_NAME base_path=$S3_SNAP_PATH"
    echo "backend image: $BACKEND_IMAGE $(docker image inspect -f '{{.Id}}' "$BACKEND_IMAGE" 2>/dev/null || echo absent)"
    echo "corpus: $CORPUS_ZST $(stat -c %s "$CORPUS_ZST" 2>/dev/null || echo absent) octets"
    echo "corpus sha256: $(sha256sum "$CORPUS_ZST" 2>/dev/null | cut -d' ' -f1 || echo absent)"
    echo "mapping sha256: $(sha256sum "$MAPPING" 2>/dev/null | cut -d' ' -f1 || echo absent)"
    echo "manifest sha256: $(sha256sum "$IN/manifest.json" 2>/dev/null | cut -d' ' -f1 || echo absent)"
    echo "expect_count: $EXPECT_COUNT"
    echo "scale: ${SCALE_LABEL:-auto}"
  } > "$OUT/versions.txt"
  # G0, volet « digests et corpus SHA-256 = manifest » : la même vérification que
  # bootstrap, mais avec le bilan JSON que lit verdict.mjs.
  timeout 1800 node "$B/manifest-verify.mjs" "$IN" "$IN/manifest.json" --quiet \
      --json "$OUT/manifest-check.json" \
    || log "manifest-verify : écart d'empreinte (voir manifest-check.json)"
  # `memoire.mjs` agrège l'échantillonneur : c'est P3 et une partie de G0.
  # exec-rehearsal §8 : les fenêtres de transition déclarées classent les écarts.
  node "$B/memoire.mjs" --sampler "$OUT/sampler.ndjson" --transitions "$OUT/transitions.ndjson" \
    --mem-disponible-unite "${MEM_DISPO_UNITE:-kio}" --out "$OUT/memoire.json" \
    || log "memoire.mjs : agrégation incomplète (voir memoire.json)"
}

# ---- emballage et poussée (autonome : ne dépend pas de pack.sh) ------------
SECRET_RE='(ACCESS_KEY|SECRET_KEY)=[A-Za-z0-9+/]{8,}|BEGIN [A-Z ]*PRIVATE KEY'
scan_secrets() {
  local hits
  hits=$(grep -rIl -E "$SECRET_RE" "$OUT" --exclude-dir=pack --exclude-dir=corpus 2>/dev/null || true)
  if [ -n "$hits" ]; then
    log "SECRET(S) DANS LES SORTIES :"
    printf '%s\n' "$hits" >&2
    return 1
  fi
}

missing_expected() {
  local ligne motif manquants=0
  # exec-rehearsal (L2) : liste absente = contrat de preuve inconnu. Avant, la
  # redirection échouait, la boucle ne tournait pas et la fonction rendait 0 :
  # DONE sans aucun contrôle (c'était le cas sur la VM B, la liste n'était pas
  # dans le bundle). Désormais c'est un manque, donc PARTIAL.
  local liste=${EXPECTED_FILES:-$B/expected-files-b.txt}
  if [ ! -s "$liste" ]; then
    log "liste des fichiers attendus absente : $liste (complétude non vérifiable)"
    printf '1\n'
    return 0
  fi
  while IFS= read -r ligne; do
    case "$ligne" in ''|'#'*) continue ;; esac
    # Un motif par ligne (`oracle-*.json`) : le nom du rapport d'oracle porte
    # l'échelle, l'archive ne peut donc pas le figer.
    motif=$ligne
    # shellcheck disable=SC2086
    if ! compgen -G "$OUT/$motif" > /dev/null; then
      log "fichier attendu absent : $motif"
      manquants=$(( manquants + 1 ))
    fi
  done < "$liste"
  printf '%s\n' "$manquants"
}

finalize() {
  local marker=$1
  # W1-02 : une seule sortie ; `FINALIZED` empêche l'emballage en double.
  [ "$FINALIZED" = "1" ] && return 0
  FINALIZED=1
  trap - ERR TERM INT
  # R5 : le fichier d'environnement porte les clés S3 vivantes : il disparaît
  # AVANT l'emballage.
  rm -f "${SURCH_ENV:-/nonexistent}"
  # exec-rehearsal §8 : une transition restée ouverte (sortie anormale) ne doit
  # pas marquer d'échantillon après coup ; memoire.mjs la signale non fermée.
  rm -f "$OUT/transition" "$OUT/transition.part"
  phase pack
  if [ "$DRY" = "1" ]; then
    log "DRY : phases planifiées dans $OUT/dry-run.txt (aucun conteneur, aucune poussée)"
    return 0
  fi
  collect_evidence || log "collecte des preuves partielle"
  local manquants
  manquants=$(missing_expected | tail -1)
  if [ "${manquants:-0}" != "0" ]; then
    log "$manquants fichier(s) attendu(s) manquant(s) : marqueur PARTIAL"
    marker=PARTIAL
    PACK_RC=1
  fi
  local result_sub=${VM_SLOT:-${ROLE_TAG:-b}}
  local run_id="${result_sub}-$(hostname -s 2>/dev/null || echo vm)-$(date -u +%Y%m%dT%H%M%SZ)"
  local pack=$OUT/pack
  local archive=$pack/$run_id.tar.zst
  mkdir -p "$pack"
  # W1-06 : un marqueur laissé par une exécution précédente ne doit jamais
  # accompagner cette archive.
  rm -f "$archive" "$archive.sha256" "$pack/DONE.json" "$pack/PARTIAL.json" "$pack/FAILED.json"
  if ! scan_secrets; then
    log "archive NON écrite : le scan de secrets a trouvé un secret dans les sorties"
    PACK_RC=1
  else
    timeout "$T_PACK" tar --zstd -cf "$archive" --exclude='./pack' --exclude='./corpus' -C "$OUT" . \
      || die "tar en échec"
    ( cd "$pack" && sha256sum "$(basename "$archive")" > "$(basename "$archive").sha256" ) || die "sha256 en échec"
    local sha bytes
    sha=$(awk '{print $1}' "$archive.sha256")
    bytes=$(stat -c %s "$archive")
    log "archive : $bytes octets, sha256 $sha"
    local reason=${REASON:-"run completed"}
    [ "$marker" = PARTIAL ] && [ -z "${REASON:-}" ] && reason="stopped before completion (deadline, missing file or stop.sh)"
    jq -n --arg marker "$marker" --arg role "${ROLE_TAG:-b}" --arg slot "$result_sub" --arg runId "$run_id" --arg at "$(date -u +%FT%TZ)" \
      --arg host "$(hostname -s 2>/dev/null || echo vm)" --arg reason "$reason" \
      --arg archive "$(basename "$archive")" --arg sha256 "$sha" --argjson bytes "$bytes" \
      --arg lastPhase "$(tr -d '\r\n' < "$OUT/phase" 2>/dev/null || echo unknown)" \
      --argjson missing "${manquants:-0}" --arg scale "${SCALE_LABEL:-auto}" --argjson expectCount "$EXPECT_COUNT" \
      '{marker:$marker, role:$role, slot:$slot, runId:$runId, at:$at, host:$host, reason:$reason,
        archive:{file:$archive, sha256:$sha256, bytes:$bytes}, lastPhase:$lastPhase,
        expectedFiles:{missing:$missing}, scale:$scale, expectCount:$expectCount}' \
      > "$pack/$marker.json"
    if [ "$PUSH" = "1" ] && [ "$S3_ON" = "1" ]; then
      local s5 dest="s3://$S3_BUCKET/$S3_PREFIX/results/$result_sub"
      s5=$(command -v s5cmd || true)
      [ -n "$s5" ] || die "s5cmd absent du PATH : impossible de pousser"
      timeout 1800 "$s5" --endpoint-url "$S3_ENDPOINT" cp "$archive" "$dest/$(basename "$archive")" >/dev/null \
        || die "poussée de l'archive en échec"
      timeout 600 "$s5" --endpoint-url "$S3_ENDPOINT" cp "$archive.sha256" "$dest/$(basename "$archive").sha256" >/dev/null \
        || die "poussée du sha256 en échec"
      timeout 300 "$s5" --endpoint-url "$S3_ENDPOINT" cp "$pack/$marker.json" "$dest/$marker.json" >/dev/null \
        || die "poussée du marqueur en échec"
      log "poussé : $dest/$(basename "$archive") ($marker)"
    else
      log "poussée sautée (--no-push, --dry-run ou S3 désactivé) : archive locale $archive"
    fi
  fi
  # Verdict : seulement si on donne l'arbre qui contient a/, b/ et l3/. Sur la
  # VM, l'arbre de la VM A n'existe pas : le verdict se calcule ailleurs.
  if [ -n "$VERDICT_RESULTS" ]; then
    node "$B/verdict.mjs" --results "$VERDICT_RESULTS" --criteres "$B/criteres.json" \
      --out "$OUT/verdict" || log "verdict.mjs : sortie non nulle (voir verdict/decision.md)"
  else
    log "verdict : non calculé sur cette VM (VERDICT_RESULTS absent) — voir criteres.json et memoire.json"
  fi
  if [ "$POWEROFF" = "1" ]; then
    sync
    guarded_poweroff "la suppression k8s reste la seule preuve d'arrêt de facturation"
  else
    log "pas d'extinction (--local / --no-poweroff)"
  fi
}

on_error() {
  local rc=$? line=${1:-?}
  [ "$FINALIZED" = "1" ] && exit "$rc"
  REASON=${REASON:-"failed in phase $(cat "$OUT/phase" 2>/dev/null || echo ?) (rc=$rc, line=$line)"}
  log "échec en phase $(cat "$OUT/phase" 2>/dev/null || echo ?) (code $rc, ligne $line) : emballage en PARTIAL"
  exit "$rc"
}
on_signal() {
  local sig=${1:-TERM}
  REASON=${REASON:-"terminated by $sig in phase $(cat "$OUT/phase" 2>/dev/null || echo ?)"}
  log "signal $sig en phase $(cat "$OUT/phase" 2>/dev/null || echo ?) : emballage en PARTIAL"
  exit 143
}
on_exit() {
  local rc=$?
  trap - ERR TERM INT EXIT
  # exec-rehearsal (L2) : sur une sortie anormale, le sampler survivait au
  # runner et écrivait sans fin dans $OUT (constaté après la répétition L2).
  # Arrêté AVANT l'emballage : sampler.ndjson est fermé quand on l'archive.
  stop_sampler || true
  if [ "$FINALIZED" != "1" ] && [ "$CHECK_EXPECTED" != "1" ]; then
    REASON=${REASON:-"runner exited (rc=$rc) in phase $(cat "$OUT/phase" 2>/dev/null || echo ?)"}
    finalize PARTIAL || true
  fi
  cleanup || true
  exit "$rc"
}
# ---- jambes partagées avec run-c.sh -----------------------------------------
# P4 (owner du 05/12) : un moteur ingère seul, au profil client de production
# (30 en vol × 500 docs), et le rapport porte `ingest_mode: sequential`.
ingest_engine() {
  local side=$1 url=$2
  local settings='{"refresh_interval":"30s","number_of_replicas":0}'
  if { [ "${RUN_H:-0}" = 1 ] || [ "${RUN_I:-0}" = 1 ] || [ "${RUN_J:-0}" = 1 ]; } && [ "$side" = es ]; then
    settings='{"refresh_interval":"30s","number_of_replicas":0,"queries.cache.enabled":false}'
  fi
  if [ -n "${INGEST_SETTINGS_OVERRIDE:-}" ]; then
    settings=$INGEST_SETTINGS_OVERRIDE
  fi
  local -a extra_args=()
  [ -n "${INGEST_WORKERS:-}" ] && extra_args+=(--workers "$INGEST_WORKERS")
  [ -n "${INGEST_MAX_BYTES:-}" ] && extra_args+=(--max-bytes "$INGEST_MAX_BYTES")
  [ -n "${INGEST_RESTORE_SETTINGS:-}" ] && extra_args+=(--restore-settings "$INGEST_RESTORE_SETTINGS")
  log "ingestion $side seule (profil ${INGEST_WORKERS:-1}w x $CONCURRENCY x $DOCS, --ingest-order sequential)"
  timeout "$T_INGEST" node "$B/bulk.mjs" --url "$url" --index "$INDEX" --corpus "$CORPUS_ZST" \
      --docs "$DOCS" --concurrency "$CONCURRENCY" --mapping "$MAPPING" \
      --settings "$settings" \
      "${extra_args[@]}" \
      --ingest-order sequential \
      --expect "$EXPECT_COUNT" --recreate --out "$OUT/bulk-$side.json" \
    || log "ingestion $side : compte non conforme (voir bulk-$side.json)"
}

# Parité à l'échelle : oracle (chauffe + relance), témoins, piles backend
# externes, rejeu HTTP --local, isolation d'alias (R13), piles éteintes.
parity_full_run() {
  local rc=0
  oracle_run || true
  timeout "$T_PARITY" node "$B/temoins-28M.mjs" --corpus "$CORPUS_ZST" --out "$RUN/campaign-v1/temoins-28M.json" \
    || log "témoins : un témoin manque (id_get restera sur l'UID de la tranche)"
  ext_up es "$ES_NAME" "$INDEX"
  ext_up surch "$SURCH_NAME" "$INDEX"
  local -a temoins_arg=()
  [ -s "$RUN/campaign-v1/temoins-28M.json" ] && temoins_arg=(--temoins "$RUN/campaign-v1/temoins-28M.json")
  timeout "$T_PARITY" node "$ENGINE_BENCH/replay.mjs" --local "${temoins_arg[@]}" --out "$OUT/api-full" \
      --es-api "http://127.0.0.1:$API_ES_PORT" --surch-api "http://127.0.0.1:$API_SURCH_PORT" \
      --env "$ENGINE_BENCH/.env" \
      --docker-logs "engine-bench-ext-es-backend" --docker-logs "engine-bench-ext-surch-backend" \
    || rc=$?
  outil_rc "parité HTTP (replay.mjs --local)" "$rc" "api-full/"
  # R13 : les journaux des deux proxies sont complets ici, l'isolation se juge
  # avant qu'on les éteigne.
  check_alias_isolation
  # run-c (bundle 19) : relevé des proxies (chemins, longueurs de préfixe)
  # avant leur arrêt ; défini par run-c.sh seulement.
  if declare -F run_c_proxy_hook > /dev/null; then
    run_c_proxy_hook parity es
    run_c_proxy_hook parity surch
  fi
  ext_down es
  ext_down surch
}

# Parité de l'index restauré : rejeu --api sur la pile restaurée, puis
# compare.mjs contre la capture `es-1` de la parité.
restored_parity_run() {
  local rc=0
  ext_up surch "$RESTORED_NAME" "$RESTORED"
  mkdir -p "$OUT/api-restored"
  # analysis-c F1 : mêmes témoins que la parité (`id_get` sur l'UID réel du
  # corpus 28,9M) ; sans eux, le cas interrogeait `ins_0000001`, absent.
  local -a temoins_arg=()
  [ -s "$RUN/campaign-v1/temoins-28M.json" ] && temoins_arg=(--temoins "$RUN/campaign-v1/temoins-28M.json")
  timeout "$T_PARITY" node "$ENGINE_BENCH/replay.mjs" --api "http://127.0.0.1:$API_SURCH_PORT" --label surch-restored \
      "${temoins_arg[@]}" --out "$OUT/api-restored" --env "$ENGINE_BENCH/.env" \
      --docker-logs "engine-bench-ext-surch-backend" \
    || rc=$?
  outil_rc "rejeu sur l'index restauré (replay.mjs --api)" "$rc" "api-restored/"
  rc=0
  timeout 600 node "$ENGINE_BENCH/compare.mjs" \
      --es "$OUT/api-full/es-1" --surch "$OUT/api-restored" --out "$OUT/api-restored/compare.json" \
    || rc=$?
  outil_rc "parité restaurée (compare.mjs contre es-1)" "$rc" "api-restored/compare.json"
  # run-c (bundle 19) : les requêtes que le backend a envoyées à l'index
  # restauré (lectures seules attendues), relevées avant l'arrêt du proxy.
  if declare -F run_c_proxy_hook > /dev/null; then
    run_c_proxy_hook restored-parity surch
  fi
  ext_down surch
}

# run-c : en bibliothèque, on s'arrête ici — ni pièges, ni déroulé de la VM B.
if [ "$RUN_B_AS_LIB" = 1 ]; then
  return 0
fi

PACK_RC=0
FINALIZED=0
trap 'on_error $LINENO' ERR
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap on_exit EXIT

# ---- déroulé ---------------------------------------------------------------
# Contrat de preuve seul : la liste des fichiers attendus se vérifie sans rien
# lancer, ce qui rend la liste testable avant une session de 5 heures.
if [ "$CHECK_EXPECTED" = "1" ]; then
  n=$(missing_expected)
  log "fichiers attendus manquants : $n (liste $EXPECTED_FILES)"
  if [ "$n" = "0" ]; then exit 0; fi
  exit 1
fi

preflight
load_s3
write_surch_env
network_up
start_sampler
prepare_load
prepare_driver
log "budgets : T_INGEST=${T_INGEST}s RUN_MAX_S=$(( RUN_DEADLINE_EPOCH - T0_EPOCH ))s coupes : étouffement si ingestion > T0+$(( CUT_SQUEEZE_S / 60 )) min, rounds restaurés à 1 si > T0+$(( CUT_RESTORED_ROUNDS_S / 60 )) min"

# --- ingest : UN moteur à la fois, profil de production ---------------------
# P4 (owner du 05/12) : « Surch doit absolument devenir au moins aussi bon ou
# meilleur qu'elastic avant toute migration ». Deux ingestions simultanées se
# disputent la machine ; le débit ne serait plus comparable. Un moteur ingère
# donc seul, au profil client de production (30 en vol × 500 docs), et le rapport
# porte `ingest_mode: sequential`.
if phase_enabled ingest; then
  phase ingest
  if [ "$DRY" = "1" ]; then
    log "DRY ingest séquentiel : ES seul puis surch seul ($CONCURRENCY × $DOCS, --ingest-order sequential)"
  else
    start_es
    ingest_engine es "$ES_URL"
    record_count es avant "$ES_URL" "$INDEX"
    stop_engine "$ES_NAME"
    start_surch "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH"
    ingest_engine surch "$SURCH_URL"
    record_count surch avant "$SURCH_URL" "$INDEX"
    # ES est relancé pour la parité et pour sa jambe de charge ; son volume reste.
    transition_begin start "$ES_NAME"
    run docker start "$ES_NAME"
    wait_http "$ES_URL" "$ES_NAME" 300
    transition_end start "$ES_NAME"
  fi
  # R8 : l'ingestion a-t-elle mangé la marge ? Les règles de coupe du §5 sont
  # décidées ici, une fois, et disent pourquoi.
  if [ "$DRY" != "1" ]; then
    INGEST_END_EPOCH=$(date -u +%s)
    INGEST_S=$(( INGEST_END_EPOCH - T0_EPOCH ))
    DEFER_SQUEEZE=0
    RESTORED_ROUNDS="$ROUNDS"
    if [ "$INGEST_S" -ge "$CUT_SQUEEZE_S" ]; then
      DEFER_SQUEEZE=1
      log "ingestion terminée à T0+$(( INGEST_S / 60 )) min (≥ $(( CUT_SQUEEZE_S / 60 )) min) : étouffement sauté (P3 restera OPEN)"
    fi
    if [ "$INGEST_S" -ge "$CUT_RESTORED_ROUNDS_S" ]; then
      RESTORED_ROUNDS=1
      log "ingestion terminée à T0+$(( INGEST_S / 60 )) min (≥ $(( CUT_RESTORED_ROUNDS_S / 60 )) min) : rounds restaurés ramenés à 1"
    fi
  fi
fi

# --- idle : repos avant les mesures de latence ------------------------------
if phase_enabled idle; then
  phase idle
  log "repos ${IDLE_S}s avant les mesures (le plan demande 5 min d'inactivité)"
  [ "$DRY" = "1" ] || sleep "$IDLE_S"
fi

# --- parity : oracle 17/17 puis catalogue complet par les backends ----------
if phase_enabled parity; then
  phase parity
  if [ "$DRY" = "1" ]; then
    log "DRY oracle --skip-bootstrap --strict-hits (chauffe + relance) + piles externes + replay --local --temoins + isolation d'alias"
  else
    parity_full_run
  fi
fi

# --- surch-load : ES arrêté, surch redémarré à froid -----------------------
if phase_enabled surch-load; then
  phase surch-load
  if [ "$DRY" = "1" ]; then
    log "DRY surch-load (ES arrêté, surch redémarré, $ROUNDS rounds, caches vidés, étouffement surch)"
  else
    stop_engine "$ES_NAME"
    # R15 : les pages du moteur précédent restent en cache sinon.
    drop_caches avant-surch-load
    restart_engine "$SURCH_NAME" "$SURCH_URL"
    warm_up "$SURCH_URL" "$INDEX"
    charge "$SURCH_URL" "$INDEX" "$OUT/load-surch.json" "$ROUNDS" "$OUT/run/load-surch.log" surch
    record_count surch apres "$SURCH_URL" "$INDEX"
    # P4 : la jambe de charge ci-dessus EST le palier 4608 MiB de surch.
    squeeze_engine surch "$SURCH_NAME" "$SURCH_URL" "$INDEX"
    # exec-rehearsal §8 : la relance au cap de service et la jambe cache-on ne
    # sont pas un palier : sans phase propre, elles héritaient du nom du
    # dernier palier (hors cap de service, écarts excusés).
    phase surch-cache-on
    restore_cap "$SURCH_NAME"
    budget_left "$T_LOAD" && charge_cache_on "$SURCH_URL" "$INDEX" "$OUT/load-surch-cache-on.json" \
      "$OUT/run/load-surch-cache-on.log" surch
  fi
fi

# --- es-load : surch arrêté, ES redémarré à froid --------------------------
if phase_enabled es-load; then
  phase es-load
  if [ "$DRY" = "1" ]; then
    log "DRY es-load (surch arrêté, ES redémarré, $ROUNDS rounds, caches vidés, étouffement ES)"
  else
    stop_engine "$SURCH_NAME"
    drop_caches avant-es-load
    restart_engine "$ES_NAME" "$ES_URL"
    warm_up "$ES_URL" "$INDEX"
    charge "$ES_URL" "$INDEX" "$OUT/load-es.json" "$ROUNDS" "$OUT/run/load-es.log" es
    record_count es apres "$ES_URL" "$INDEX"
    squeeze_engine es "$ES_NAME" "$ES_URL" "$INDEX"
    phase es-cache-on
    restore_cap "$ES_NAME"
    budget_left "$T_LOAD" && charge_cache_on "$ES_URL" "$INDEX" "$OUT/load-es-cache-on.json" \
      "$OUT/run/load-es-cache-on.log" es
  fi
fi

# --- snapshot, restauration, charge et parité sur l'index restauré ---------
if phase_enabled surch-snapshot; then
  # Le moteur a été arrêté pour `es-load` : il est relancé ici, mais un PUT sur le
  # dépôt de snapshot juste après `docker start` tombe sur un service qui démarre.
  [ "$DRY" = "1" ] || { transition_begin start "$SURCH_NAME"; run docker start "$SURCH_NAME"; wait_http "$SURCH_URL" "$SURCH_NAME" 300; transition_end start "$SURCH_NAME"; }
  snapshot_surch
fi
if phase_enabled surch-restore; then
  restore_surch
  phase surch-restored-load
  if [ "$DRY" = "1" ]; then
    log "DRY surch-restored-load ($ROUNDS rounds, ${RESTORED_ROUNDS:-$ROUNDS} si coupe)"
  else
    warm_up "$RESTORED_URL" "$RESTORED"
    charge "$RESTORED_URL" "$RESTORED" "$OUT/load-surch-restored.json" "${RESTORED_ROUNDS:-$ROUNDS}" \
      "$OUT/run/load-surch-restored.log" surch-restored
  fi
fi
if phase_enabled restored-parity; then
  phase restored-parity
  if [ "$DRY" = "1" ]; then
    log "DRY restored-parity : replay --api sur la pile restaurée puis compare.mjs contre es-1"
  else
    restored_parity_run
  fi
fi

stop_sampler
finalize DONE
exit "$PACK_RC"
