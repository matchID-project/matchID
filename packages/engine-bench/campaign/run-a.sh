#!/usr/bin/env bash
# run-a.sh — runner de la VM A (campaign v1, plan §4).
#
# Source : surch `deploy/bench-local/vm-surch-ci.sh`, image candidate
# ghcr.io/rhanka/surch@sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad
# (commit 4a578ce48d089e908959acb196cd06e659dc34cd ; dernière section de
# addendum-image-25eca75.md, 2026-12-07, qui remplace 25eca75 et ff64f63) et
# harnais au commit
# d209516bf63a5aee64b46b669856eecbe0767596 (revue R19 ; copie dérivée, jamais
# modifiée dans ~/src/surch). Les mesures d'indexation (docs/s, disque, RSS,
# anon, sondes de latence) viennent de `fair-ab.sh` ; le rejeu de charge vient
# de `scripts/bench/deces-backend-load.ts`, dont une copie dérivée est produite
# ici pour ajouter `request_cache=false` (revue R20).
#
# Ce que cette copie CHANGE par rapport à l'original (plan §3 B4) :
#   1. `OUT=/srv/bench/out`, `ROUNDS=3`, `CONCURRENCY=4`, `LINK_CONCURRENCY=2`,
#      `SETS=50`, `ENGINES="es surch"`, S3 activé.
#   2. 3 rounds de charge sur l'index restauré (l'original en fait 1,
#      vm-surch-ci.sh:172).
#   3. Marqueur de phase écrit avant chaque étape ($OUT/phase + $OUT/phases.ndjson).
#   4. Échantillonneur cgroup v2 (sampler.sh) démarré avant la première mesure
#      et arrêté avant l'emballage.
#   5. Étranglement des DEUX moteurs, besoin contre besoin (revue W1-07) : même
#      échelle (defaut 4096 → 1024 MiB par pas de 512), même charge réduite
#      déterministe, plancher = dernier palier PASSÉ, délai du pilote dérivé de
#      la jambe mesurée. Il tourne dans la fenêtre de hold de chaque moteur,
#      seule fenêtre où le conteneur de fair-ab existe encore.
#   6. `timeout` sur chaque phase et échéance globale comptée DEPUIS LE DÉMARRAGE
#      de la VM (T0+6:30, revue R8) : au-delà, on emballe ce qui existe et on
#      écrit PARTIAL. Un veilleur indépendant envoie TERM à l'échéance (W1-08).
#   7. `XDG_RUNTIME_DIR` exporté vers /srv/bench/run SEULEMENT s'il est vide
#      (revue R17) : le verrou de fair-ab.sh est
#      `${XDG_RUNTIME_DIR:-/tmp}/fair-ab.lock` (fair-ab.sh:467), et une session
#      de la station a déjà le sien — l'écraser ferait tourner deux fair-ab en
#      parallèle sur les mêmes noms fixes. Les montages `/tmp` des conteneurs de
#      fair-ab sont des volumes docker, pas le /tmp de l'hôte.
#   8. Préflight refusant de démarrer si un conteneur `fairab-*` ou le réseau
#      `fair-ab-net` existe déjà (une autre session peut lancer fair-ab sur la
#      workstation).
#   9. À la sortie : caps relus dans les cgroups, OOM par phase (oom.jsonl),
#      lignes OOM de dmesg, df, versions, noms de conteneurs (containers.json)
#      → pack.sh (tar.zst, sha256, scan de secrets) → poussée → DONE.json ou
#      PARTIAL.json → extinction (sauf --no-poweroff). Le fichier
#      d'environnement du conteneur surch est supprimé AVANT l'emballage
#      (revue R5).
#  10. `restore-timing.json` suit le schéma unique
#      `{schema, count, expected, restore_s, first_query_s, total_s}` (revue
#      R12) ; `--check-restore-timing <fichier>` en vérifie la validité sans
#      lancer de campagne.
#  11. (fix3) Conditions de mesure confirmées par surch le 2026-12-07 :
#      `SURCH_FUZZY_UNION*` et `SURCH_ORDERED_SORT*` ne sont JAMAIS posés (les
#      défauts activent l'union de dictionnaires et le tri ordonné) — retirés de
#      l'environnement s'ils arrivent par bench.env, et leur absence est relue
#      dans chaque conteneur surch (noms seuls) ; le digest de l'image est relevé
#      dans `surch-image.json`. `surch_field_sort_ordered_terms_total` est relu
#      avant et après chaque jambe de charge surch (`ordered-sort.json`), et
#      avant/après chaque passe par le pilote dérivé (`ORDERED_SORT_METRIC=1`).
#
#   ./run-a.sh                 campagne complète
#   ./run-a.sh --no-poweroff   pour L1 (on garde la VM pour le diagnostic)
#   ./run-a.sh --phases boot,es-index
#   ./run-a.sh --check-restore-timing out/restore-timing.json
#
# Aucun `.env` n'est lu, aucun secret n'est affiché : /etc/bench/s3.env (mode
# 600) est recopié dans un fichier d'environnement temporaire mode 600 pour le
# seul conteneur surch, et supprimé au nettoyage.
#
# Revue W1-02 : `set -E` (errtrace) est indispensable — tout le travail se fait
# dans des fonctions, et sans `-E` le trap ERR ne se déclenche pas. Surtout, il
# n'y a plus qu'UNE sortie : un trap EXIT passe par `finalize PARTIAL` si rien
# n'a été finalisé, donc `die`, une commande ratée et un signal emballent et
# poussent tous les trois.
set -Eeuo pipefail
export LC_ALL=C
# W1-05 : cloud-init ne pose pas HOME, et `fair-ab.sh@d209516:32` lit ${HOME}
# sous `set -u`. On le pose avant tout appel, et on le transmet au harnais.
export HOME=${HOME:-/root}

IN=${BENCH_IN:-/srv/bench/in}
OUT=${BENCH_OUT:-/srv/bench/out}
RUN=${BENCH_RUN:-/srv/bench/run}
[ -s "$RUN/bench.env" ] && . "$RUN/bench.env"
export TMPDIR=$RUN
# R17 : ne pas écraser un XDG_RUNTIME_DIR déjà posé par la session appelante.
[ -n "${XDG_RUNTIME_DIR:-}" ] || export XDG_RUNTIME_DIR=$RUN
export PATH="$IN/toolchain/bin:$PATH"

SURCH_REPO=$IN/surch
MATCHID_SRC=$IN/matchid
MAPPING=${MAPPING:-$SURCH_REPO/tests/matchid_compat/deces/mapping_real.json}
CORPUS_ZST=${CORPUS_ZST:-$IN/corpus/deces-28M.ndjson.zst}
CORPUS=${CORPUS:-$OUT/corpus/deces-28M.ndjson}
CPUSET=${CPUSET:-0}
MEM_LIMIT=${MEM_LIMIT:-4608m}
SETS=${SETS:-50}
ROUNDS=${ROUNDS:-3}
CONCURRENCY=${CONCURRENCY:-4}
LINK_CONCURRENCY=${LINK_CONCURRENCY:-2}
ENGINES=${ENGINES:-es surch}
HOLD=${HOLD:-7201}
INDEX=deces_bench
NET=fair-ab-net
# W1-15 : le pilote de charge, les feeders et l'échantillonneur sont épinglés
# HORS du cœur du moteur (`CPUSET`, plan §4 « CPU isolation »). Sans cela, le
# scheduler place des fils du pilote sur le cœur saturé par le moteur et p95
# (P1) mesure du bruit, pas le moteur.
PIN_CPUS=${PIN_CPUS:-1-3}
# W1-07 : l'échelle d'étranglement est la MÊME pour les deux moteurs (« besoin
# contre besoin », addendum du propriétaire, critère 2). Elle descend jusqu'à
# 1024 MiB, sinon une comparaison de planchers ≤ 0,50 est impossible dès que le
# plancher ES est élevé.
SQUEEZE_ON=${SQUEEZE_ON:-1}
SQUEEZE_TOP_MIB=${SQUEEZE_TOP_MIB:-4096}
SQUEEZE_FLOOR_MIB=${SQUEEZE_FLOOR_MIB:-1024}
SQUEEZE_STEP_MIB=${SQUEEZE_STEP_MIB:-512}
SQUEEZE_LADDER=${SQUEEZE_LADDER:-}
# Charge d'étranglement : sous-ensemble déterministe du même corpus de charge
# (un jeu sur `SQUEEZE_SET_STRIDE`), pour que chaque palier tienne en quelques
# minutes. Identique pour les deux moteurs : c'est la même charge.
SQUEEZE_SET_STRIDE=${SQUEEZE_SET_STRIDE:-5}
SQUEEZE_MIN_TIMEOUT_S=${SQUEEZE_MIN_TIMEOUT_S:-600}
# Images : étiquettes locales posées par bundle.sh sur les digests gelés.
# fix3 : candidat e6d4355b (commit 4a578ce) ; l'étiquette inscrite dans le
# manifeste du bundle (`.surch.tag`) prime sur ce défaut, pour qu'un runner et
# un bundle ne puissent pas désigner deux images différentes.
SURCH_IMAGE_DEFAULT=campaign-v1/surch:sha-4a578ce
if [ -z "${SURCH_IMAGE:-}" ] && [ -s "$IN/manifest.json" ]; then
  SURCH_IMAGE=$(jq -r '.surch.tag // empty' "$IN/manifest.json" 2>/dev/null || true)
fi
SURCH_IMAGE=${SURCH_IMAGE:-$SURCH_IMAGE_DEFAULT}
ES_IMAGE=${ES_IMAGE:-campaign-v1/es:8.6.1}
S3_ENV_FILE=${S3_ENV_FILE:-/etc/bench/s3.env}
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
S3_REGION=${S3_REGION:-fr-par}
# exec-rehearsal (L1) : le préfixe n'arrivait que par bench.env. Lancé seul, le
# premier battement mourait sur « S3_PREFIX: unbound variable » (set -u), et
# l'emballage aussi : aucune archive. Même défaut que run-b.sh et collect.sh.
S3_PREFIX=${S3_PREFIX:-campaign-v1}
# W1-06 : le nom du snapshot et le chemin de base portent l'identifiant de la
# passe. Un `snap` laissé par une répétition (L1) faisait refuser le snapshot
# (`snapshot [surchci:snap] already exists`) et coûtait C4 et P3.
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-a}
S3_BASE_PATH=${S3_BASE_PATH:-snap/a-$RUN_ID}
SNAP_REPO=${SNAP_REPO:-surchci}
SNAP_NAME=${SNAP_NAME:-snap-$RUN_ID}
POWEROFF=1
PHASES=
CHECK_RESTORE_TIMING=
# Pilote de charge : la copie dérivée (R20) est écrite sous $OUT pour que sa
# provenance parte dans l'archive.
LOAD_DRIVER_SRC=$SURCH_REPO/scripts/bench/deces-backend-load.ts
LOAD_DRIVER=$OUT/load-driver/deces-backend-load.ts

# Budgets par phase (plan §4, VM A ; revue R8 : T_INDEX 90 min par moteur).
T_BOOT=2700 T_INDEX=5400 T_LOAD=2700 T_SNAP=1800 T_RESTORE=4500 T_SQUEEZE=2400 T_PACK=900
# review-fix3 F5 : budget RÉSERVÉ à la restauration avant chaque palier
# d'étranglement. C4 exige restauration + première requête ≤ 30 min : au-delà la
# porte échoue de toute façon, donc 1 800 s suffisent à l'estimation.
T_RESTORE_EST=${T_RESTORE_EST:-1800}
# Durée maximale du démarrage d'un moteur à un palier (wait_engine_ready).
T_READY=${T_READY:-240}
# Attente entre deux essais de poussée (W1-09). Réglable à 0 pour les recettes :
# sinon le cas « trois essais puis second canal » coûte 20 + 40 s de sommeil.
RETRY_BACKOFF_S=${RETRY_BACKOFF_S:-20}
# Échéance murale de la VM A, comptée DEPUIS LE DÉMARRAGE (T0+6:30, revue R8) :
# le décompressage du corpus et le préflight entament déjà ce budget. Le timer
# de secours de la VM (stop.sh) est à T0+7:00, la destruction k8s à T0+8:00.
RUN_A_DEADLINE_S=${RUN_A_DEADLINE_S:-23400}

while [ $# -gt 0 ]; do
  case "$1" in
    --no-poweroff) POWEROFF=0; shift ;;
    --phases=*) PHASES=${1#*=}; shift ;;
    --phases) PHASES=${2:?}; shift 2 ;;
    --squeeze=*) SQUEEZE_ON=1; SQUEEZE_LADDER=${1#*=}; shift ;;
    --squeeze) SQUEEZE_ON=1; SQUEEZE_LADDER=${2:?}; shift 2 ;;
    --no-squeeze) SQUEEZE_ON=0; shift ;;
    --check-restore-timing=*) CHECK_RESTORE_TIMING=${1#*=}; shift ;;
    --check-restore-timing) CHECK_RESTORE_TIMING=${2:?}; shift 2 ;;
    -h|--help) sed -n '2,60p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'usage : %s [--no-poweroff] [--phases=a,b] [--squeeze="3584 3072"] [--no-squeeze] [--check-restore-timing <fichier>]\n' "$0" >&2; exit 2 ;;
  esac
done

log() { printf '[run-a %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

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

REASON=
die() { REASON=${REASON:-"$*"}; log "FAIL: $*"; exit 1; }
now_ms() { date +%s%3N; }

# fix3 — conditions de mesure confirmées par surch (addendum 2026-12-07) : ni
# `SURCH_FUZZY_UNION` ni `SURCH_ORDERED_SORT` (ni leurs variantes `_MAX_*`) ne
# doivent être posés ; les défauts activent l'union des dictionnaires et le tri
# ordonné. Ils n'atteignent un conteneur que par un fichier d'environnement ou un
# `-e` explicite, mais un bench.env ou un user-data qui les porterait serait
# hérité par fair-ab.sh : on les retire ici, une fois, et on le dit (noms seuls).
SURCH_TOGGLES_STRIPPED=
for _v in $(compgen -v | grep -E '^SURCH_(FUZZY_UNION|ORDERED_SORT)' || true); do
  SURCH_TOGGLES_STRIPPED="$SURCH_TOGGLES_STRIPPED $_v"
  unset "$_v"
done
unset _v
SURCH_TOGGLES_STRIPPED=${SURCH_TOGGLES_STRIPPED# }
[ -z "$SURCH_TOGGLES_STRIPPED" ] \
  || log "conditions surch : variable(s) retirée(s) de l'environnement (défauts exigés) : $SURCH_TOGGLES_STRIPPED"
# W1-15 : préfixe d'épinglage, vide si `taskset` manque (jamais silencieux).
if command -v taskset >/dev/null 2>&1 && [ -n "$PIN_CPUS" ]; then
  PIN=(taskset -c "$PIN_CPUS")
else
  PIN=()
fi

# ---- R12 : schéma unique du temps de restauration --------------------------
# Les deux runners (VM A et VM B) écrivent le même objet, et le verdict ne
# compare plus jamais `undefined`. Champs : `count` documents ramenés,
# `expected` documents attendus (manifeste), `restore_s` durée du `_restore`,
# `first_query_s` du début du `_restore` à la première requête servie,
# `total_s` du début du `_restore` au `_count` final.
check_restore_timing() {
  local file=$1
  [ -s "$file" ] || { printf 'restore-timing absent ou vide : %s\n' "$file" >&2; exit 1; }
  if jq -e '
      .schema == "campaign-v1/restore-timing"
      and (.count | type) == "number"
      and (.expected | type) == "number"
      and (.expected > 0)
      and (.restore_s | type) == "number"
      and (.first_query_s | type) == "number"
      and (.total_s | type) == "number"
    ' "$file" >/dev/null 2>&1; then
    jq -r '"restore-timing ok : count=\(.count) expected=\(.expected) restore_s=\(.restore_s) first_query_s=\(.first_query_s) total_s=\(.total_s)"' "$file"
    return 0
  fi
  printf 'restore-timing INVALIDE : %s\n' "$file" >&2
  jq -r 'to_entries[] | "  \(.key) = \(.value | tojson)"' "$file" >&2 2>/dev/null || cat "$file" >&2
  printf '  attendu : {schema:"campaign-v1/restore-timing", count, expected, restore_s, first_query_s, total_s} — des nombres tous définis (un champ absent ou null est OPEN pour le verdict)\n' >&2
  return 1
}
if [ -n "$CHECK_RESTORE_TIMING" ]; then
  check_restore_timing "$CHECK_RESTORE_TIMING"
  exit $?
fi

RUN_DEADLINE_EPOCH=${RUN_DEADLINE_EPOCH:-0}
boot_epoch() {
  # T0 = maintenant - uptime. `BOOT_EPOCH` permet de rejouer hors VM.
  if [ -n "${BOOT_EPOCH:-}" ]; then printf '%s\n' "$BOOT_EPOCH"; return 0; fi
  local up=0
  [ -r /proc/uptime ] && up=$(awk '{print int($1)}' /proc/uptime)
  printf '%s\n' "$(( $(date -u +%s) - up ))"
}
if [ "$RUN_DEADLINE_EPOCH" = "0" ]; then
  RUN_DEADLINE_EPOCH=$(( $(boot_epoch) + RUN_A_DEADLINE_S ))
  log "échéance : T0 + $(( RUN_A_DEADLINE_S / 60 )) min $(date -u -d "@$RUN_DEADLINE_EPOCH" +%FT%TZ)"
  if [ "$RUN_DEADLINE_EPOCH" -le "$(date -u +%s)" ]; then
    log "ATTENTION : échéance déjà passée — les jambes facultatives seront sautées"
  fi
fi
budget_left() { [ "$(( RUN_DEADLINE_EPOCH - $(date -u +%s) ))" -ge "$1" ]; }

# exec-rehearsal (L1) : $RUN n'existe que si bootstrap l'a créé. Lancé seul
# (répétition), write_surch_env et le verrou de finalize y écrivaient sans qu'il
# existe : échec en boot, puis aucun PARTIAL (voir finalize).
mkdir -p "$OUT/run" "$OUT/corpus" "$OUT/fair-ab" "$RUN"
: > "$OUT/phases.ndjson"
: > "$OUT/transitions.ndjson"
rm -f "$OUT/transition"
: > "$OUT/oom.jsonl"
: > "$OUT/cache-stats.jsonl"
: > "$OUT/counts.jsonl"
: > "$OUT/ordered-sort.jsonl"
: > "$OUT/surch-conditions.jsonl"
echo boot > "$OUT/phase"
# W1-20 : un marqueur d'arrêt laissé par une passe précédente (L1 rejoué dans
# le même $OUT) ferait sortir l'échantillonneur après un tick.
rm -f "$OUT/run/stop" "$RUN/pushed"
# W1-16 : le journal du runner part dans $OUT, donc dans l'archive. Sans lui,
# un PARTIAL n'emportait aucune cause de panne (tout allait dans
# /var/log/cloud-init-output.log, jamais emballé). Aucune valeur de secret n'y
# passe : les clés ne sont jamais affichées.
if [ "${RUN_A_LOG:-1}" = "1" ]; then
  exec > >(tee -a "$OUT/runner.log") 2>&1
  log "journal du runner : $OUT/runner.log"
fi

# ---- transitions déclarées (exec-rehearsal §8, même contrat que run-b.sh) ----
# `transition_begin <nature> <conteneur> [libellé]` / `transition_end <nature> <conteneur>` :
# événements begin/end dans `$OUT/transitions.ndjson` (memoire.mjs --transitions :
# un écart d'échantillonnage couvert est rapporté, pas compté pour G0) et, sauf
# pour un palier (`squeeze`), une ligne « <conteneur> <nature> » dans
# `$OUT/transition` que le sampler porte sur les échantillons de ce conteneur
# (écartés du cap de service). Les redémarrages internes de fair-ab.sh (gelé)
# ne sont pas déclarables : le sampler n'écrit plus de ligne pour un cgroup qui
# disparaît pendant sa lecture.
transition_event() {
  local event=$1 kind=$2 container=$3 label=${4:-}
  printf '{"t":"%s","event":"%s","kind":"%s","container":"%s","label":"%s","phase":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" "$event" "$kind" "$container" "${label//\"/}" \
    "$(tr -d '\r\n"' < "$OUT/phase" 2>/dev/null)" >> "$OUT/transitions.ndjson"
}
transition_begin() {
  local kind=$1 container=$2 label=${3:-}
  transition_event begin "$kind" "$container" "${label:-$kind $container}"
  [ "$kind" = squeeze ] || printf '%s %s\n' "$container" "$kind" >> "$OUT/transition"
  return 0
}
transition_end() {
  local kind=$1 container=$2 reste
  transition_event end "$kind" "$container"
  if [ "$kind" != squeeze ] && [ -f "$OUT/transition" ]; then
    reste=$(grep -v -x -F "$container $kind" "$OUT/transition" 2>/dev/null || true)
    if [ -n "$reste" ]; then printf '%s\n' "$reste" > "$OUT/transition.part" && mv "$OUT/transition.part" "$OUT/transition"
    else rm -f "$OUT/transition"; fi
  fi
  return 0
}

phase() {
  printf '{"t":"%s","phase":"%s"}\n' "$(date -u +%FT%TZ)" "$1" >> "$OUT/phases.ndjson"
  printf '%s\n' "$1" > "$OUT/phase"
  log "=== phase $1 (budget restant $(( (RUN_DEADLINE_EPOCH - $(date -u +%s)) / 60 )) min) ==="
  heartbeat "$1" || true
}

push_small() {
  # Poussée d'un objet de quelques centaines d'octets (battement de cœur).
  # Clés lues dans un fichier mode 600, supprimé aussitôt, jamais affichées.
  local src=$1 key=$2 rcfile=$RUN/.curlrc.hb rc=1
  [ -s "$S3_ENV_FILE" ] || return 1
  ( umask 077
    # shellcheck disable=SC1090
    . "$S3_ENV_FILE"
    printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:%s:s3"\n' \
      "${BENCH_S3_ACCESS_KEY:-}" "${BENCH_S3_SECRET_KEY:-}" "$S3_REGION" > "$rcfile" ) 2>/dev/null || return 1
  timeout 30 curl -fsS --connect-timeout 10 --max-time 25 -K "$rcfile" -T "$src" \
    "${S3_ENDPOINT%/}/$S3_BUCKET/$key" >/dev/null 2>&1 && rc=0
  rm -f "$rcfile"
  return "$rc"
}

heartbeat() {
  # W1-27 : après BOOT.json, rien ne distinguait « mesure encore » de
  # « bloqué ». Un battement par phase laisse collect.sh nommer la dernière
  # phase connue dans son ordre de destruction.
  local p=$1
  [ "${S3_ON:-0}" = "1" ] || return 0
  jq -nc --arg role "$ROLE_ARG" --arg at "$(date -u +%FT%TZ)" --arg phase "$p" \
    --arg host "$(hostname -s 2>/dev/null || echo vm)" --arg current "$(cat "$OUT/phase" 2>/dev/null || echo "$p")" \
    --argjson budget "$(( RUN_DEADLINE_EPOCH - $(date -u +%s) ))" \
    '{marker:"HEARTBEAT", role:$role, host:$host, at:$at, phase:$phase, current_phase:$current, budget_left_s:$budget}' \
    > "$OUT/heartbeat.json" 2>/dev/null || return 0
  push_small "$OUT/heartbeat.json" "$S3_PREFIX/results/$ROLE_ARG/HEARTBEAT.json" \
    || log "battement $p non poussé (réseau ou bucket)"
}
phase_enabled() {
  # --phases= pour rejouer un sous-ensemble (L1, diagnostic) ; défaut tout.
  [ -z "$PHASES" ] && return 0
  case ",$PHASES," in *",$1,"*) return 0 ;; *) return 1 ;; esac
}

# ---- secret S3 -------------------------------------------------------------
S3_ON=0
SURCH_ENV=
load_s3() {
  [ -s "$S3_ENV_FILE" ] || { log "S3 désactivé : $S3_ENV_FILE absent (B13)"; return 0; }
  # shellcheck disable=SC1090
  . "$S3_ENV_FILE"
  [ -n "${BENCH_S3_BUCKET:-}" ] && [ -n "${BENCH_S3_ACCESS_KEY:-}" ] && [ -n "${BENCH_S3_SECRET_KEY:-}" ] \
    || die "secret S3 incomplet : noms BENCH_S3_* attendus (valeurs jamais affichées)"
  S3_BUCKET=$BENCH_S3_BUCKET
  export AWS_ACCESS_KEY_ID=$BENCH_S3_ACCESS_KEY AWS_SECRET_ACCESS_KEY=$BENCH_S3_SECRET_KEY
  export AWS_REGION=$S3_REGION AWS_DEFAULT_REGION=$S3_REGION
  S3_ON=1
  log "S3 activé : bucket présent, clés chargées (valeurs non affichées)"
}

# Le conteneur surch reçoit ses clés par fichier d'environnement (jamais en
# ligne de commande, jamais affiché), mode 600. Il est hors de $OUT (pack.sh
# met en quarantaine tout `*.env` trouvé dans les sorties) et finalize() le
# supprime avant l'emballage (revue R5).
# review-fix3 F6 : le fichier existe désormais AVEC OU SANS S3. Sans lui, le
# conteneur d'indexation de fair-ab n'avait pas de SURCH_DATA_DIR (surch écrit
# alors sous TMPDIR), et un redémarrage d'étranglement qui pose
# SURCH_DATA_DIR=/tmp/data ouvrait un index vide.
SURCH_DATA_DIR_CT=/tmp/data
write_surch_env() {
  SURCH_ENV=$RUN/.surch.env
  ( umask 077
    {
      echo "SURCH_DATA_DIR=$SURCH_DATA_DIR_CT"
      # R7 : le conteneur restauré reçoit les mêmes réglages validés que
      # l'indexation (`vm-surch-ci.sh@d209516:81-82`). Sans eux, il sert avec
      # les postings en RAM et les sources non compressées : P3 mesurerait une
      # configuration non validée, ou le conteneur tomberait sous le cap.
      echo "SURCH_POSTINGS_DISK=1"
      echo "SURCH_SOURCE_COMPRESS=1"
      if [ "$S3_ON" = 1 ]; then
        echo "SURCH_S3_CLIENT_DEFAULT_ACCESS_KEY=$BENCH_S3_ACCESS_KEY"
        echo "SURCH_S3_CLIENT_DEFAULT_SECRET_KEY=$BENCH_S3_SECRET_KEY"
      fi
    } > "$SURCH_ENV" )
}

# review-fix3 F10(b) : UN jeu de variables pour TOUT conteneur surch que ce
# runner lance lui-même (paliers d'étranglement, restauration) — l'env validé
# de l'addendum (« Measurement conditions confirmed by surch, 2026-12-07 »),
# budgets d'indexation compris. Le conteneur restauré n'en recevait que trois.
# `SURCH_ENV_REQUIRED` est la liste relue dans chaque conteneur surch
# (`surch-image.json`, `env.all_containers_complete`).
SURCH_ENV_REQUIRED="SURCH_DATA_DIR SURCH_DENSIFY_BUDGET_DOCS SURCH_ELASTIC_PRODUCT_COMPAT SURCH_FLUSH_BUDGET_BYTES SURCH_MERGE_FANIN SURCH_MERGE_MAX_DOCS SURCH_PORT SURCH_POSTINGS_DISK SURCH_SOURCE_COMPRESS"
SURCH_RUN_ENV=()
surch_env_args() {
  SURCH_RUN_ENV=(-e SURCH_PORT=9200 -e SURCH_ELASTIC_PRODUCT_COMPAT=1
    -e "SURCH_DATA_DIR=$SURCH_DATA_DIR_CT" -e SURCH_POSTINGS_DISK=1 -e SURCH_SOURCE_COMPRESS=1
    -e "SURCH_FLUSH_BUDGET_BYTES=${SURCH_FLUSH_BUDGET_BYTES:-268435456}"
    -e "SURCH_MERGE_FANIN=${SURCH_MERGE_FANIN:-8}"
    -e "SURCH_MERGE_MAX_DOCS=${SURCH_MERGE_MAX_DOCS:-7000000}"
    -e "SURCH_DENSIFY_BUDGET_DOCS=${SURCH_DENSIFY_BUDGET_DOCS:-1000000}")
  if [ -n "${SURCH_ENV:-}" ] && [ -s "$SURCH_ENV" ]; then SURCH_RUN_ENV+=(--env-file "$SURCH_ENV"); fi
}

cleanup() {
  rm -f "${SURCH_ENV:-/nonexistent}"
  docker rm -f fairab-restore >/dev/null 2>&1 || true
  docker volume rm fairab-vol-restore >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}

# ---- préflight -------------------------------------------------------------
preflight() {
  log "préflight"
  local missing='' tool
  for tool in docker jq curl node tsx zstd; do
    command -v "$tool" >/dev/null || missing="$missing $tool"
  done
  [ -z "$missing" ] || die "outils manquants :$missing"
  [ -s "$MAPPING" ] || die "mapping absent : $MAPPING"
  [ -s "$SURCH_REPO/deploy/bench-local/fair-ab.sh" ] || die "fair-ab.sh absent du bundle : $SURCH_REPO"
  [ -s "$SURCH_REPO/scripts/bench/deces-backend-load.ts" ] || die "rejeu de charge absent du bundle"
  [ -s "$IN/scripts/load-driver-patch.mjs" ] || die "load-driver-patch.mjs absent du bundle (R20)"
  [ -f "$MATCHID_SRC/packages/deces-backend/src/buildRequest.ts" ] || die "buildRequest.ts absent : $MATCHID_SRC"
  docker image inspect "$SURCH_IMAGE" >/dev/null 2>&1 || die "image surch absente : $SURCH_IMAGE"
  docker image inspect "$ES_IMAGE" >/dev/null 2>&1 || die "image ES absente : $ES_IMAGE"
  # Un fair-ab d'une autre session sur la même machine fausserait tout : on
  # refuse plutôt que de mesurer à côté.
  local leftovers
  leftovers=$(docker ps -a --format '{{.Names}}' | grep -E '^fairab-' || true)
  [ -z "$leftovers" ] || die "conteneurs fair-ab déjà présents : $(echo "$leftovers" | tr '\n' ' ')"
  ! docker network inspect "$NET" >/dev/null 2>&1 || die "réseau $NET déjà présent"
  local mem_avail
  mem_avail=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
  [ "$mem_avail" -ge 9728 ] || die "préflight mémoire : ${mem_avail}MiB disponibles < 9728MiB (cap moteur + scope harnais + marge)"
  log "préflight ok : mémoire disponible ${mem_avail}MiB"
}

# ---- échantillonneur -------------------------------------------------------
SAMPLER_PID=
start_sampler() {
  phase sampler-on
  # W1-04 : `bash` (le bit d'exécution ne traverse pas le bucket) ; W1-15 :
  # épinglé hors du cœur du moteur.
  "${PIN[@]}" bash "$IN/scripts/sampler.sh" --out "$OUT" --interval 2 &
  SAMPLER_PID=$!
  log "sampler démarré (pid $SAMPLER_PID, cpus ${PIN_CPUS:-tous})"
  # W1-04/W1-20 : lancé en arrière-plan, un sampler mort ne se voyait pas, et
  # la campagne finissait en DONE sans une seule ligne de mémoire (C1 et P3
  # OPEN). On exige le processus vivant ET des lignes qui arrivent.
  local i lines=0
  for i in $(seq 1 10); do
    kill -0 "$SAMPLER_PID" 2>/dev/null || die "sampler mort au démarrage (voir $OUT/runner.log)"
    sleep 1
    lines=$(wc -l < "$OUT/sampler.ndjson" 2>/dev/null || echo 0)
    [ "$lines" -gt 0 ] && break
  done
  [ "$lines" -gt 0 ] || die "sampler vivant mais muet après 10 s : aucun échantillon dans $OUT/sampler.ndjson"
  log "sampler vivant : $lines ligne(s) après 10 s"
}
stop_sampler() {
  [ -n "$SAMPLER_PID" ] || return 0
  : > "$OUT/run/stop"
  for _ in $(seq 1 30); do kill -0 "$SAMPLER_PID" 2>/dev/null || break; sleep 1; done
  kill "$SAMPLER_PID" 2>/dev/null || true
  wait "$SAMPLER_PID" 2>/dev/null || true
  SAMPLER_PID=
  log "sampler arrêté ($(wc -l < "$OUT/sampler.ndjson" 2>/dev/null || echo 0) lignes)"
}

# ---- corpus ----------------------------------------------------------------
prepare_corpus() {
  phase corpus
  if [ -s "$CORPUS" ] && [ "$(stat -c %s "$CORPUS")" -gt 10000000000 ]; then
    log "corpus déjà décompressé : $CORPUS"
  else
    log "décompression de $CORPUS_ZST vers $CORPUS (fair-ab exige un fichier simple)"
    timeout "$T_BOOT" zstd -dc "$CORPUS_ZST" > "$CORPUS.part" || die "décompression du corpus en échec"
    mv "$CORPUS.part" "$CORPUS"
  fi
  log "corpus : $(stat -c %s "$CORPUS") octets"
}

# ---- corpus de charge ------------------------------------------------------
LOAD=$OUT/load-corpus.json
prepare_load() {
  if [ -s "$LOAD" ]; then
    log "corpus de charge déjà présent : $LOAD"
    return 0
  fi
  phase load-corpus
  log "génération du corpus de charge ($SETS jeux) depuis $CORPUS"
  MATCHID_BACKEND_SRC="$MATCHID_SRC/packages/deces-backend/src" \
  NODE_PATH="$SURCH_REPO/scripts/matchid/stubs" \
  SETS="$SETS" SEED=42 \
    timeout "$T_BOOT" tsx "$SURCH_REPO/scripts/matchid/gen-deces-backend-load.ts" "$CORPUS" > "$LOAD.part" \
    || die "génération du corpus de charge en échec"
  mv "$LOAD.part" "$LOAD"
  # W1-26 : l'empreinte du corpus de charge part avec les preuves. La génération
  # est déterministe (SETS, SEED=42) mais rien ne le prouvait : deux VM (A et B,
  # L3) pouvaient mesurer des corpus différents sans que la comparaison le voie.
  # Le corpus lui-même n'est pas dans le bundle (il se dérive du corpus de 2 Go,
  # absent des stations) ; c'est cette empreinte que L3 compare entre les VM.
  ( cd "$OUT" && sha256sum load-corpus.json > load-corpus.sha256 ) \
    || die "empreinte du corpus de charge en échec"
  log "corpus de charge : $(wc -c < "$LOAD") octets, sha256 $(cut -d' ' -f1 "$OUT/load-corpus.sha256") (set=$SETS seed=42)"
}

prepare_load_driver() {
  # R20 : copie dérivée du pilote, avec `request_cache=false` sur chaque
  # `_search` mesurée. La source reste intacte ; la provenance part dans
  # l'archive ($OUT/load-driver.provenance.json).
  phase load-driver
  local harness=''
  [ -s "$IN/manifest.json" ] && harness=$(jq -r '.surch.harnessCommit // empty' "$IN/manifest.json" 2>/dev/null || true)
  mkdir -p "$(dirname -- "$LOAD_DRIVER")"
  node "$IN/scripts/load-driver-patch.mjs" --source "$LOAD_DRIVER_SRC" --dest "$LOAD_DRIVER" \
      --provenance "$OUT/load-driver.provenance.json" ${harness:+--harness-commit "$harness"} > /dev/null \
    || die "copie dérivée du pilote de charge impossible (source non épinglée ?)"
  log "pilote de charge dérivé : $LOAD_DRIVER (request_cache=false sur les _search mesurées)"
}

expected_docs() {
  # Documents attendus dans l'index restauré : le compte du corpus, noté par
  # bundle.sh dans le manifeste. Jamais deviné : sans lui, le verdict reste OPEN.
  local d=''
  [ -s "$IN/manifest.json" ] && d=$(jq -r '.corpus.docs // empty' "$IN/manifest.json" 2>/dev/null || true)
  if [ -z "$d" ] && [ -n "${CORPUS_DOCS:-}" ]; then d=$CORPUS_DOCS; fi
  printf '%s\n' "${d:-null}"
}

# ---- utilitaires -----------------------------------------------------------
engine_ip() { docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$1"; }

s3_repo_body() {
  jq -nc --arg b "$S3_BUCKET" --arg e "$S3_ENDPOINT" --arg r "$S3_REGION" --arg p "$S3_BASE_PATH" --argjson ro "$1" \
    '{type:"s3",settings:{bucket:$b,endpoint:$e,region:$r,base_path:$p,readonly:$ro}}'
}

record_caps() {
  # G0 : les caps se relisent dans le cgroup v2, pas dans les arguments.
  local container=$1 label=$2 dir id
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

record_oom() {
  # R18 : l'état OOM de chaque conteneur à la fin de chaque phase. Le verdict
  # doit conclure FAIL dès qu'une source montre un kill (delta du sampler,
  # `OOMKilled`, code 137, dmesg) et OPEN seulement si toutes manquent.
  # `docker inspect -f` seulement : un `docker inspect` complet afficherait
  # `Config.Env`, clés S3 comprises (R6).
  local container=$1 label=$2 state oom exit_code
  state=$(docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}' "$container" 2>/dev/null || echo "unknown unknown")
  oom=${state%% *}
  exit_code=${state##* }
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg phase "$label" --arg container "$container" \
    --arg oom "$oom" --arg ec "$exit_code" \
    '{t:$t, phase:$phase, container:$container, oom_killed:($oom == "true"), exit_code:($ec | tonumber?)}' \
    >> "$OUT/oom.jsonl"
}

record_cache_stats() {
  # W1-13. Deux corrections par rapport à la version revue :
  #   1. ES expose `_all.total.request_cache` (le chemin `_all.request_cache`
  #      n'existe pas : la valeur était toujours `null`, donc G0 OPEN) ;
  #   2. les compteurs sont CUMULÉS : un relevé unique après la jambe contient
  #      la chauffe et le round « caches ouverts ». On relève donc AVANT et
  #      APRÈS le pilote, on publie le delta, et on retire les hits que le
  #      round informatif explique (le rapport porte son compte :
  #      `driver_patch.cache_on_round`).
  # Un compteur surch absent vaut 0 seulement si /_prometheus_metrics a
  # répondu 200.
  local engine=$1 url=$2 report=$3 tag=$4
  local before after
  # Le relevé AVANT est pris juste avant le lancement du pilote
  # (`cache_stat_before`) : les compteurs sont cumulés, donc le delta entre ce
  # relevé et celui d'après la jambe borne les hits des rounds mesurés.
  before=$(cat "$OUT/.cache-before-$tag.json" 2>/dev/null || printf '{"engine":"%s","before":"absent"}' "$engine")
  after=$(cache_snapshot "$engine" "$url")
  # fix3 (W1-13, reste) : la version précédente retirait du delta de jambe le
  # NOMBRE DE REQUÊTES du round caches ouverts, pas ses hits. Toutes ne touchent
  # pas le cache (seules les /agg `size:0` le font chez ES) : de vrais hits des
  # rounds mesurés disparaissaient sous la soustraction, et G0 passait à tort.
  # Source retenue, dans l'ordre :
  #   1. `driver_patch.pass_probe.measured_request_cache_hits` : le pilote relit
  #      le compteur autour de CHAQUE passe et somme les seules passes mesurées ;
  #   2. sinon le delta de jambe ENTIER, sans soustraction : il majore les hits
  #      mesurés (chauffe et round informatif compris). Un faux FAIL se relit,
  #      un faux PASS ne se voit pas.
  local cache_on=0 measured=null field source=none
  case "$engine" in es) field=es_request_cache_hits ;; *) field=surch_search_cache_hit_total ;; esac
  if [ -s "$report" ]; then
    cache_on=$(jq -r '[.driver_patch.cache_on_round.all.count // empty] | map(select(. != null)) | .[0] // 0' "$report" 2>/dev/null || echo 0)
    measured=$(jq -r '.driver_patch.pass_probe.measured_request_cache_hits // empty | numbers' "$report" 2>/dev/null || true)
    if [ -n "$measured" ]; then source=driver-pass-probe; else measured=null; fi
  fi
  local b a
  b=$(printf '%s' "$before" | jq -r --arg f "$field" '.[$f] // empty' 2>/dev/null || true)
  a=$(printf '%s' "$after" | jq -r --arg f "$field" '.[$f] // empty' 2>/dev/null || true)
  if [ "$source" = none ] && [ -n "$b" ] && [ -n "$a" ]; then
    measured=$(( a - b ))
    source=leg-delta-upper-bound
  fi
  local leg
  case "$engine" in es) leg=es-load ;; surch) leg=surch-load ;; surch-restaure) leg=surch-restored-load ;; *) leg=$engine ;; esac
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg engine "$engine" --arg leg "$leg" --arg source "$source" \
    --argjson before "$before" --argjson after "$after" \
    --argjson cache_on "${cache_on:-0}" --argjson measured "${measured:-null}" \
    '{t:$t, leg:$leg, engine:$engine, measured:true, before:$before, after:$after,
      cache_on_round_requests:($cache_on|tonumber? // 0),
      request_cache_hits:$measured, measured_rounds_cache_hits:$measured, source:$source}' \
    >> "$OUT/cache-stats.jsonl"
  log "$engine : cache, ${measured:-?} hit(s) sur les rounds mesurés (source $source)"
}

# cache_stat_before <engine> <url> <tag> : relevé AVANT la jambe de charge,
# consommé par record_cache_stats.
cache_stat_before() {
  cache_snapshot "$1" "$2" > "$OUT/.cache-before-$3.json"
}

# cache_snapshot <engine> <url> → objet JSON sur la sortie standard
#   ES   : {engine:"es", es_request_cache_hits: n|null}
#   surch: {engine:"surch", surch_search_cache_hit_total: n|null}
cache_snapshot() {
  local engine=$1 url=$2 value=null code=null out=$OUT/.metrics.tmp body
  if [ "$engine" = es ]; then
    body=$(timeout 60 curl -fsS "$url/_stats/request_cache" 2>/dev/null || true)
    if [ -n "$body" ]; then
      # fix3 (W1-13, reste) : le champ ES s'appelle `hit_count`
      # (`RequestCacheStats` : memory_size_in_bytes, evictions, hit_count,
      # miss_count). `.hit` n'existe pas : la valeur était toujours null, donc
      # G0 « caches » OPEN pour ES — la recette le masquait en servant `hit`.
      value=$(printf '%s' "$body" | jq -r '._all.total.request_cache.hit_count // empty' 2>/dev/null || true)
      [ -n "$value" ] || value=null
    fi
    jq -nc --arg engine "$engine" --argjson hits "$value" \
      '{engine:$engine, es_request_cache_hits:$hits}'
    return 0
  fi
  code=$(timeout 60 curl -sS -o "$out" -w '%{http_code}' "$url/_prometheus_metrics" 2>/dev/null || echo 000)
  if [ "$code" = "200" ] && [ -s "$out" ]; then
    # Compteur enregistré au premier hit : absent = 0, mais seulement si
    # l'endpoint a répondu 200 (sinon la preuve est absente, pas nulle).
    value=$(awk '/^surch_search_cache_hit_total/ {s+=$2} END {printf "%d", s+0}' "$out")
  else
    code="\"$code\""
    value=null
  fi
  rm -f "$out"
  jq -nc --arg engine "$engine" --argjson hits "$value" --argjson http "${code}" \
    '{engine:$engine, surch_search_cache_hit_total:$hits, prometheus_http_status:$http}'
}

record_count() {
  # W1-25 : G0 exige `_count = N` avant ET après la charge. La version revue ne
  # lisait le compte qu'à travers fair-ab et sur l'index restauré.
  local engine=$1 url=$2 index=$3 leg=$4 count=null
  count=$(timeout 120 curl -fsS "$url/$index/_count" 2>/dev/null | jq -r '.count // empty' 2>/dev/null || true)
  [ -n "$count" ] || count=null
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg engine "$engine" --arg index "$index" \
    --arg leg "$leg" --argjson count "${count}" \
    '{t:$t, engine:$engine, index:$index, leg:$leg, count:$count}' >> "$OUT/counts.jsonl"
  log "$engine : _count($index) après $leg = ${count}"
}

# ---- fix3 : conditions de mesure surch (addendum 2026-12-07) ---------------
# Le tri mono-champ de 4a578ce passe par le parcours ordonné des termes ; s'il
# retombe sur le chemin `_source`, rien ne le signale sauf ce compteur, et le
# p95 monte vers 3 s. Il est relu avant et après chaque jambe de charge surch
# (`ordered-sort.jsonl` → `ordered-sort.json`), et le pilote dérivé le relit
# autour de chaque passe (`ORDERED_SORT_METRIC=1`, rapport de charge). Le
# verdict garde P1 OPEN s'il n'a pas grandi.
ORDERED_SORT_METRIC=surch_field_sort_ordered_terms_total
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
  toggles=$(printf '%s\n' "$names" | grep -E '^SURCH_(FUZZY_UNION|ORDERED_SORT)' || true)
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg c "$container" \
    --arg names "$names" --arg toggles "$toggles" \
    '{t:$t, container:$c, env_names:($names | split("\n") | map(select(length > 0))),
      toggles_present:($toggles | split("\n") | map(select(length > 0)))}' \
    >> "$OUT/surch-conditions.jsonl"
  if [ -n "$toggles" ]; then
    log "ATTENTION conditions surch : $container porte $(printf '%s' "$toggles" | tr '\n' ' ')(défauts exigés) — P1 restera OPEN"
  else
    log "conditions surch : $container sans SURCH_FUZZY_UNION* ni SURCH_ORDERED_SORT* (défauts)"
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
  jq -n --arg tag "$SURCH_IMAGE" --arg id "$id" --arg revision "$revision" --arg repo "$repo_digests" \
    --arg pinnedDigest "$pinned_digest" --arg pinnedRef "$pinned_ref" --arg commit "$commit" \
    --arg configDigest "$config_digest" --arg archiveManifest "${archive_manifest:-}" --arg stripped "$SURCH_TOGGLES_STRIPPED" \
    --argjson conditions "$conditions" --arg required "$SURCH_ENV_REQUIRED" \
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
      toggles:{required:"unset (defaults: fuzzy union on, ordered sort on)",
               stripped_from_runner_env:($stripped | split(" ") | map(select(length > 0))),
               per_container:$conditions,
               all_containers_clean:(if ($conditions | length) == 0 then null
                                     else all($conditions[]; (.toggles_present | length) == 0) end)},
      env:{required:($required | split(" ")),
           rule:"every surch container carries the validated env of the addendum (review-fix3 F10(b)); names only",
           missing_per_container:[$conditions[] | {container, missing:(($required | split(" ")) - .env_names)} | select((.missing | length) > 0)],
           all_containers_complete:(if ($conditions | length) == 0 then null
                                    else all($conditions[]; (($required | split(" ")) - .env_names | length) == 0) end)}}' \
    > "$OUT/surch-image.json" 2>/dev/null || log "surch-image.json non écrit"
}

# ---- un moteur : mesures fair-ab puis rejeu de charge pendant le hold ------
run_engine() {
  local engine=$1 fab_log="$OUT/fair-ab/$1.log" url ip fab t0
  phase "$engine-index"
  log "$engine : fair-ab.sh (indexation, disque, mémoire, sondes)"
  # W1-05 : `fair-ab.sh:32` lit ${HOME} sous `set -u` et meurt si cloud-init ne
  # l'a pas posé ; `DATA_FILE` est inutilisé quand `BULK_FILE` est donné mais
  # évite tout repli sur `$HOME/Téléchargements/…`.
  ENGINES=$engine CPUSET=$CPUSET MEM_LIMIT=$MEM_LIMIT BULK_FILE=$CORPUS MAPPING_FILE=$MAPPING \
    HOME="${HOME:-/root}" DATA_FILE=/dev/null \
    PROBE_FIELD_NOM=NOM PROBE_FIELD_PRENOMS=PRENOMS POSTINGS_DISK=1 SURCH_SOURCE_COMPRESS=1 \
    SURCH_FLUSH_BUDGET_BYTES=${SURCH_FLUSH_BUDGET_BYTES:-268435456} \
    SURCH_MERGE_FANIN=${SURCH_MERGE_FANIN:-8} \
    SURCH_DENSIFY_BUDGET_DOCS=${SURCH_DENSIFY_BUDGET_DOCS:-1000000} \
    SURCH_MERGE_MAX_DOCS=${SURCH_MERGE_MAX_DOCS:-7000000} \
    SURCH_IMAGE=$SURCH_IMAGE ES_IMAGE=$ES_IMAGE SURCH_ENV_FILE=$SURCH_ENV HOLD_SECONDS=$HOLD \
    OUT_DIR="$OUT/fair-ab" \
    bash "$SURCH_REPO/deploy/bench-local/fair-ab.sh" > "$fab_log" 2>&1 &
  fab=$!
  # F5 : le palier d'étranglement sait si fair-ab (donc le hold) est encore là.
  FAB_PID=$fab
  t0=$(date -u +%s)
  until grep -q "HOLD_SECONDS=$HOLD" "$fab_log" 2>/dev/null; do
    kill -0 "$fab" 2>/dev/null || { wait "$fab" || true; die "$engine : fair-ab.sh s'est arrêté avant son hold (voir $fab_log)"; }
    [ $(( $(date -u +%s) - t0 )) -lt "$T_INDEX" ] || die "$engine : indexation au-delà de ${T_INDEX}s"
    sleep 10
  done
  # Fenêtre de hold : fair-ab dort $HOLD secondes à partir d'ici, puis démonte
  # le conteneur et le volume. Tout ce qu'on ajoute (charge, étranglement) doit
  # finir avant, avec une marge.
  HOLD_START=$(date -u +%s)
  HOLD_DEADLINE=$(( HOLD_START + HOLD - 120 ))
  record_caps "fairab-$engine" "$engine-index"
  record_oom "fairab-$engine" "$engine-index"
  ip=$(engine_ip "fairab-$engine")
  url="http://$ip:9200"
  record_count "$engine" "$url" "$INDEX" "$engine-index"
  phase "$engine-load"
  log "$engine : rejeu de charge sur $url ($ROUNDS rounds, pilote dérivé R20)"
  cache_stat_before "$engine" "$url" "$engine"
  # fix3 : compteur du tri ordonné autour de la jambe (et de chaque passe, par
  # le pilote) — surch seulement ; ES n'a pas cet endpoint.
  local om=es
  if [ "$engine" = surch ]; then
    om=surch
    surch_conditions_record "fairab-$engine"
    ordered_sort_snapshot "$url" surch-load before
  fi
  PASS_PROBE=$om timeout "$T_LOAD" "${PIN[@]}" tsx "$LOAD_DRIVER" \
      --url "$url" --replay "$LOAD" --index "$INDEX" --out "$OUT/load-$engine.json" \
      --concurrency "$CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds "$ROUNDS" \
    || log "$engine : le rejeu a signalé des erreurs (conservées dans load-$engine.json)"
  if [ "$engine" = surch ]; then ordered_sort_snapshot "$url" surch-load after; fi
  record_cache_stats "$engine" "$url" "$OUT/load-$engine.json" "$engine"
  record_oom "fairab-$engine" "$engine-load"
  record_count "$engine" "$url" "$INDEX" "$engine-load"

  if [ "$engine" = surch ] && [ "$S3_ON" = 1 ]; then
    phase surch-snapshot
    log "surch : snapshot vers s3://…/$S3_BASE_PATH (nom $SNAP_NAME)"
    printf '%s' "$(s3_repo_body false)" > "$OUT/.s3repo.json"
    timeout "$T_SNAP" curl -fsS -XPUT "$url/_snapshot/$SNAP_REPO" -H 'content-type: application/json' \
      --data-binary @"$OUT/.s3repo.json" > /dev/null || die "surch : dépôt de snapshot refusé"
    rm -f "$OUT/.s3repo.json"
    local s0; s0=$(now_ms)
    timeout "$T_SNAP" curl -fsS -XPUT "$url/_snapshot/$SNAP_REPO/$SNAP_NAME?wait_for_completion=true" \
      -H 'content-type: application/json' \
      -d "{\"indices\":\"$INDEX\",\"include_global_state\":false}" > "$OUT/snapshot.json" \
      || die "surch : snapshot en échec"
    jq -n --argjson ms "$(( $(now_ms) - s0 ))" --arg name "$SNAP_NAME" --arg base "$S3_BASE_PATH" \
      '{snapshot_ms:$ms, name:$name, base_path:$base}' > "$OUT/snapshot-timing.json"
    log "surch : snapshot $SNAP_NAME terminé en $(( ( $(now_ms) - s0 ) / 1000 ))s"
  fi

  # W1-07 : étranglement DANS la fenêtre de hold, sur le conteneur de fair-ab
  # (le même index, le même conteneur, la même charge pour les deux moteurs :
  # « besoin contre besoin »). Après le hold, fair-ab démonte le conteneur et
  # le volume, et il n'y a plus rien à étrangler.
  squeeze_engine "$engine" || log "$engine : étranglement interrompu (voir $OUT/squeeze-$engine.jsonl)"

  # Fin du hold : fair-ab.sh dort "$HOLD" secondes puis démonte.
  pkill -f "^sleep $HOLD\$" || true
  wait "$fab" || log "$engine : fair-ab.sh sorti en erreur (voir $fab_log)"
}

# Un entier décimal, sinon `null` : la seule forme admise pour --argjson.
entier_ou_null() {
  if [[ "${1:-}" =~ ^[0-9]+$ ]]; then printf '%s\n' "$1"; else printf 'null\n'; fi
}
# Pic mémoire d'un conteneur, lu dans son cgroup v2 côté hôte.
restore_peak_bytes() {
  local id dir
  id=$(docker inspect -f '{{.Id}}' "$1" 2>/dev/null) || { printf 'null\n'; return 0; }
  dir=$(find /sys/fs/cgroup -maxdepth 3 -name "docker-$id.scope" -print -quit 2>/dev/null || true)
  entier_ou_null "$(head -1 "$dir/memory.peak" 2>/dev/null || true)"
}

# ---- restauration puis charge sur l'index restauré -------------------------
restore_surch() {
  phase surch-restore
  local url c r0 restore_ms count first_query_ms total_ms peak data_bytes expected
  docker network create "$NET" >/dev/null 2>&1 || true
  docker volume create fairab-vol-restore >/dev/null
  # R7 + review-fix3 F10(b) : le conteneur restauré reçoit l'env validé COMPLET
  # (budgets d'indexation compris), le même que tout autre conteneur surch.
  surch_env_args
  transition_begin start fairab-restore
  docker run -d --name fairab-restore --network "$NET" --cpuset-cpus="$CPUSET" \
    --memory="$MEM_LIMIT" --memory-swap="$MEM_LIMIT" -v fairab-vol-restore:/tmp \
    "${SURCH_RUN_ENV[@]}" \
    "$SURCH_IMAGE" > /dev/null || die "conteneur de restauration impossible à démarrer"
  url="http://$(engine_ip fairab-restore):9200"
  for c in $(seq 1 120); do curl -fsS "$url/" > /dev/null 2>&1 && break; sleep 1; done
  curl -fsS "$url/" > /dev/null 2>&1 || die "surch restauré ne répond pas"
  transition_end start fairab-restore
  record_caps fairab-restore surch-restore
  printf '%s' "$(s3_repo_body true)" > "$OUT/.s3repo.json"
  timeout 300 curl -fsS -XPUT "$url/_snapshot/$SNAP_REPO" -H 'content-type: application/json' \
    --data-binary @"$OUT/.s3repo.json" > /dev/null || die "dépôt de snapshot (lecture) refusé"
  rm -f "$OUT/.s3repo.json"
  printf '%s' "{\"indices\":\"$INDEX\",\"include_global_state\":false,\"rename_pattern\":\"^$INDEX\$\",\"rename_replacement\":\"${INDEX}_restored\",\"index_settings\":{\"index.number_of_replicas\":0}}" > "$OUT/.restore.json"
  r0=$(now_ms)
  timeout "$T_RESTORE" curl -fsS -XPOST "$url/_snapshot/$SNAP_REPO/$SNAP_NAME/_restore?wait_for_completion=true" \
    -H 'content-type: application/json' --data-binary @"$OUT/.restore.json" > "$OUT/restore.json" \
    || die "restauration en échec"
  restore_ms=$(( $(now_ms) - r0 ))
  rm -f "$OUT/.restore.json"
  timeout 300 curl -fsS -XPOST "$url/${INDEX}_restored/_search" -H 'content-type: application/json' \
    -d '{"query":{"match":{"NOM":"MARTIN"}},"size":1}' > /dev/null || die "première requête en échec"
  first_query_ms=$(( $(now_ms) - r0 ))
  count=$(timeout 120 curl -fsS "$url/${INDEX}_restored/_count" | jq '.count') || count=null
  total_ms=$(( $(now_ms) - r0 ))
  # exec-rehearsal (L1) : la restauration réussissait (10 000 docs) et le
  # runner mourait quand même sur « jq: invalid JSON text passed to --argjson » :
  # `du` sur un dossier que surch écrit encore peut sortir en 1 APRÈS avoir
  # imprimé le total, et `… | cut -f1 || echo null` rendait « 6573458\nnull ».
  # Par ailleurs l'image surch n'a pas `cat` : `docker exec … cat memory.peak`
  # rendait toujours null. Le pic se lit donc côté hôte (même cgroup que
  # record_caps), et chaque valeur passée à --argjson est un entier ou null.
  peak=$(restore_peak_bytes fairab-restore)
  data_bytes=$(docker run --rm -v fairab-vol-restore:/d alpine:3 du -sb /d/data 2>/dev/null | cut -f1 | head -1 || true)
  expected=$(expected_docs)
  count=$(entier_ou_null "${count:-}"); peak=$(entier_ou_null "${peak:-}")
  data_bytes=$(entier_ou_null "${data_bytes:-}"); expected=$(entier_ou_null "${expected:-}")
  # R12 : un seul schéma pour les deux runners. Aucun champ n'est inventé : un
  # `count` ou un `expected` non obtenu reste `null`, et le verdict le voit
  # OPEN au lieu de comparer `undefined`.
  jq -n --argjson restore_ms "$restore_ms" --argjson first_query_ms "$first_query_ms" \
    --argjson total_ms "$total_ms" --argjson c "${count:-null}" --argjson e "${expected:-null}" \
    --argjson p "${peak:-null}" --argjson d "${data_bytes:-null}" \
    '{schema:"campaign-v1/restore-timing",
      count:$c, expected:$e,
      restore_s:($restore_ms / 1000), first_query_s:($first_query_ms / 1000), total_s:($total_ms / 1000),
      restore_ms:$restore_ms, first_query_ms:$first_query_ms, total_ms:$total_ms,
      memory_peak_bytes:$p, restored_data_dir_bytes:$d}' \
    > "$OUT/restore-timing.json"
  check_restore_timing "$OUT/restore-timing.json" || log "restore-timing.json incomplet (le verdict le verra OPEN, jamais PASS)"
  log "restauration : $(( restore_ms / 1000 ))s, _count=$count (attendu $expected), première requête à $(( first_query_ms / 1000 ))s"

  phase surch-restored-load
  log "surch restauré : $ROUNDS rounds de charge (l'original n'en faisait qu'un)"
  cache_stat_before surch-restaure "$url" surch-restaure
  surch_conditions_record fairab-restore
  ordered_sort_snapshot "$url" surch-restored-load before
  PASS_PROBE=surch timeout "$T_LOAD" "${PIN[@]}" tsx "$LOAD_DRIVER" \
      --url "$url" --replay "$LOAD" --index "${INDEX}_restored" --out "$OUT/load-surch-restored.json" \
      --concurrency "$CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds "$ROUNDS" \
    || log "surch restauré : le rejeu a signalé des erreurs"
  ordered_sort_snapshot "$url" surch-restored-load after
  record_cache_stats surch-restaure "$url" "$OUT/load-surch-restored.json" surch-restaure
  record_caps fairab-restore surch-restored-load
  record_oom fairab-restore surch-restored-load
  record_count surch-restaure "$url" "${INDEX}_restored" surch-restored-load
}

# ---- étranglement : les DEUX moteurs, besoin contre besoin ------------------
# Revue W1-07. Ce que la version revue ratait, et que cette section corrige :
#   - aucun palier ES (le critère 2 du propriétaire demande les deux planchers) ;
#   - une échelle qui s'arrêtait à 2048 MiB, donc un ratio ≤ 0,50 impossible ;
#   - 300 s de `timeout` fixes, qui tuaient le pilote (aucun rapport écrit, donc
#     « erreurs = 1 », donc premier palier déclaré en échec) ;
#   - un plancher = premier palier EN ÉCHEC au lieu du dernier palier PASSÉ.
# Ici : même échelle, même charge, même protocole pour les deux moteurs, dans
# la fenêtre de hold de chacun (seule fenêtre où le conteneur du moteur existe
# encore), et un délai du pilote dérivé de la jambe principale mesurée.
squeeze_ladder() {
  if [ -n "$SQUEEZE_LADDER" ]; then printf '%s\n' "$SQUEEZE_LADDER"; return 0; fi
  local mib=$SQUEEZE_TOP_MIB out=()
  while [ "$mib" -ge "$SQUEEZE_FLOOR_MIB" ]; do out+=("$mib"); mib=$((mib - SQUEEZE_STEP_MIB)); done
  printf '%s\n' "${out[*]}"
}

squeeze_replay() {
  # Sous-ensemble déterministe du corpus de charge : les jeux dont le suffixe
  # `#k` est multiple de SQUEEZE_SET_STRIDE. Les deux moteurs reçoivent le même
  # fichier, donc la même charge (resolution : le générateur écrit des jeux
  # numérotés `#0`, `#1`, … — cf. gen-deces-backend-load.ts@d209516).
  local dst=$OUT/squeeze-replay.json
  if [ -s "$dst" ]; then printf '%s\n' "$dst"; return 0; fi
  [ -s "$LOAD" ] || return 1
  jq --argjson stride "$SQUEEZE_SET_STRIDE" '
    .requests |= map(select((.name | capture("#(?<k>[0-9]+)$").k | tonumber) % $stride == 0))
  ' "$LOAD" > "$dst.part" || return 1
  mv "$dst.part" "$dst"
  printf '%s\n' "$dst"
}

squeeze_timeout_s() {
  # Délai du pilote d'étranglement : 2,5 × la durée estimée des passes de la
  # charge réduite, jamais moins de SQUEEZE_MIN_TIMEOUT_S. Estimé depuis la
  # jambe principale réellement mesurée (`search.wall_ms`, `link.wall_ms` par
  # round) : c'est la seule façon de ne pas tuer un moteur simplement lent.
  local report=$1 replay=$2 frac num denom search_pass=0 link_pass=0 est=0
  if [ -s "$report" ]; then
    search_pass=$(jq -r '((.search.wall_ms // 0) / ((.rounds // 1) | if . < 1 then 1 else . end)) | floor' "$report" 2>/dev/null || echo 0)
    link_pass=$(jq -r '((.link.wall_ms // 0) / ((.rounds // 1) | if . < 1 then 1 else . end)) | floor' "$report" 2>/dev/null || echo 0)
  fi
  num=$(jq -r '[.requests[] | select(.request.body != null)] | length' "$replay" 2>/dev/null || echo 0)
  denom=$(jq -r '[.requests[] | select(.request.body != null)] | length' "$LOAD" 2>/dev/null || echo 0)
  if [ "${denom:-0}" -gt 0 ]; then frac=$(( (num * 100) / denom )); else frac=100; fi
  # 3 passes de recherche (chauffe + caches ouverts + 1 round mesuré) et 2
  # passes de lien, à l'échelle du sous-ensemble.
  est=$(( (3 * search_pass + 2 * link_pass) * frac / 100 / 1000 ))
  local t=$(( est * 5 / 2 ))
  [ "$t" -lt "$SQUEEZE_MIN_TIMEOUT_S" ] && t=$SQUEEZE_MIN_TIMEOUT_S
  printf '%s\n' "$t"
}

wait_engine_ready() {
  # wait_engine_ready <engine> <url> <secondes> : vrai si l'API répond.
  local engine=$1 url=$2 limit=${3:-240} i state
  for i in $(seq 1 "$limit"); do
    if timeout 15 curl -fsS "$url/_cluster/health?wait_for_status=yellow&timeout=5s" >/dev/null 2>&1; then
      return 0
    fi
    state=$(docker inspect -f '{{.State.Running}} {{.State.OOMKilled}}' "fairab-$engine" 2>/dev/null || echo "false false")
    case "$state" in
      *" true") return 2 ;;   # OOM pendant le démarrage
      false*) return 3 ;;     # conteneur mort
    esac
    sleep 1
  done
  return 1
}

start_engine_capped() {
  # start_engine_capped <engine> <cap_mib> : repose le conteneur du moteur sur
  # son volume, avec le cap demandé. Même `docker run` que
  # fair-ab.sh@d209516:3459-3480 (mêmes montages, même réseau, règle de tas
  # ES = cap/2), seul le cap change : c'est ce qui rend les deux moteurs
  # comparables.
  local engine=$1 cap=$2 heap=$(( $2 / 2 )) vol=fairab-vol-$engine cid=fairab-$engine
  docker rm -f "$cid" >/dev/null 2>&1 || true
  if [ "$engine" = es ]; then
    docker run -d --name "$cid" --network "$NET" \
      --cpuset-cpus="$CPUSET" --memory="${cap}m" --memory-swap="${cap}m" \
      -v "$vol:/usr/share/elasticsearch/data" \
      -e discovery.type=single-node -e xpack.security.enabled=false \
      -e "ES_JAVA_OPTS=-Xms${heap}m -Xmx${heap}m" -e bootstrap.memory_lock=false \
      "$ES_IMAGE" >/dev/null || return 1
  else
    # F6/F10(b) : SURCH_DATA_DIR explicite et env validé complet (surch_env_args).
    surch_env_args
    docker run -d --name "$cid" --network "$NET" \
      --cpuset-cpus="$CPUSET" --memory="${cap}m" --memory-swap="${cap}m" \
      -v "$vol:/tmp" \
      "${SURCH_RUN_ENV[@]}" \
      "$SURCH_IMAGE" >/dev/null || return 1
  fi
  return 0
}

squeeze_engine() {
  local engine=$1 ndjson=$OUT/squeeze-$engine.jsonl report=$OUT/squeeze-$engine.json
  local url replay cap status errors oom wall tmo ready rc start_s stopped_by=grid_end
  local -a steps_caps=()
  if [ "$SQUEEZE_ON" != "1" ]; then log "$engine : étranglement désactivé (--no-squeeze)"; return 0; fi
  local ladder; ladder=$(squeeze_ladder)
  if [ -z "$ladder" ]; then log "$engine : échelle d'étranglement vide"; return 0; fi
  replay=$(squeeze_replay) || { log "$engine : corpus de charge réduit impossible à écrire, étranglement sauté"; return 0; }
  tmo=$(squeeze_timeout_s "$OUT/load-$engine.json" "$replay")
  phase "$engine-squeeze"
  log "$engine : étranglement, échelle [$ladder] MiB, charge réduite $(dirname "$replay")/$(basename "$replay"), délai pilote ${tmo}s"
  : > "$ndjson"
  # fix3 (W1-07, complément) : le palier du cap de SERVICE est démontré par la
  # jambe de charge principale, comme sur la VM B (`from: load-leg`). Sans lui,
  # un moteur qui sert la charge à 4608 MiB mais rate 4096 n'avait AUCUN
  # plancher (null → P3 OPEN), alors que son plancher est 4608.
  local serve_cap=${MEM_LIMIT%m} leg_errors leg_oom leg_status run_ladder=$ladder
  if [[ "$serve_cap" =~ ^[0-9]+$ ]]; then
    leg_errors=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$OUT/load-$engine.json" 2>/dev/null || echo null)
    [ -n "$leg_errors" ] || leg_errors=null
    leg_oom=$(docker inspect -f '{{.State.OOMKilled}}' "fairab-$engine" 2>/dev/null || echo unknown)
    if [ "$leg_errors" = "0" ] && [ "$leg_oom" != "true" ]; then leg_status=pass; else leg_status=fail; fi
    jq -nc --argjson cap "$serve_cap" --argjson heap "$(( serve_cap / 2 ))" --arg status "$leg_status" \
      --argjson errors "$leg_errors" --arg oom "$leg_oom" \
      '{cap_mib:$cap, heap_mib:$heap, status:$status, errors:$errors, oom_killed:($oom=="true"),
        wall_s:null, driver_timeout_s:null, from:"load-leg"}' >> "$ndjson"
    log "$engine : palier de service ${serve_cap}MiB (jambe de charge) → $leg_status"
    if [ "$leg_status" != pass ]; then
      log "$engine : le cap de service n'est pas tenu, la descente n'a pas de sens"
      run_ladder=
      stopped_by=serve_cap_fail
    fi
  else
    log "$engine : MEM_LIMIT=$MEM_LIMIT non exprimé en MiB, palier de service non inscrit"
  fi
  # review-fix3 F3 : la cause d'arrêt de la descente est inscrite. Un plancher
  # n'en est un que si la descente s'est arrêtée sur un palier qui ne sert pas
  # (fail, slow) ou au bas de la grille ; une descente coupée par le hold ou
  # l'échéance ne donne qu'un majorant (le verdict la lit OPEN).
  # review-fix3 F5 : un palier ne démarre que s'il peut finir AVANT le
  # démontage de fair-ab (fin du hold) et sans entamer le budget réservé à la
  # restauration, à sa charge et à l'emballage.
  # review-fix3 F6 : après chaque redémarrage, _count doit valoir le compte
  # attendu ; sinon le palier est `invalid` (index vide ou partiel) et la
  # descente s'arrête.
  local need reserve count_ref count_now
  reserve=$(( 3 * T_PACK ))
  if [ "$S3_ON" = 1 ] && phase_enabled surch-restore; then reserve=$(( reserve + T_RESTORE_EST + T_LOAD )); fi
  need=$(( T_READY + tmo + 60 ))
  count_ref=$(expected_docs)
  if ! [[ "$count_ref" =~ ^[0-9]+$ ]]; then
    count_ref=$(jq -s -r --arg leg "$engine-load" '[.[] | select(.leg == $leg) | .count][-1] // empty' "$OUT/counts.jsonl" 2>/dev/null || true)
  fi
  for cap in $run_ladder; do
    if [ -n "${HOLD_DEADLINE:-}" ] && [ $(( $(date -u +%s) + need )) -gt "$HOLD_DEADLINE" ]; then
      log "$engine : fenêtre de hold insuffisante pour ${cap}MiB (${need}s nécessaires), paliers restants non testés"
      stopped_by=hold
      break
    fi
    if ! budget_left $(( need + reserve )); then
      log "$engine : échéance de la VM trop proche pour ${cap}MiB (palier ${need}s + réserve restauration/emballage ${reserve}s)"
      stopped_by=deadline
      break
    fi
    steps_caps+=("$cap")
    phase "$engine-squeeze-$cap"
    # exec-rehearsal §8 : palier entier = transition déclarée ; redémarrage aussi.
    transition_begin squeeze "fairab-$engine" "$engine-squeeze-$cap"
    status=fail; errors=null; oom=false; wall=0; count_now=null
    log "$engine : palier ${cap}MiB (tas ES $(( cap / 2 ))m) — redémarrage du conteneur"
    start_s=$(date -u +%s)
    transition_begin restart "fairab-$engine" "palier $cap MiB fairab-$engine"
    if start_engine_capped "$engine" "$cap"; then
      ready=0; wait_engine_ready "$engine" "http://$(engine_ip "fairab-$engine" 2>/dev/null):9200" "$T_READY" || ready=$?
      transition_end restart "fairab-$engine"
      if [ "$ready" = 0 ]; then
        url="http://$(engine_ip "fairab-$engine"):9200"
        record_count "$engine" "$url" "$INDEX" "$engine-squeeze-$cap"
        count_now=$(jq -s -r --arg leg "$engine-squeeze-$cap" '[.[] | select(.leg == $leg) | .count][-1] // "null"' "$OUT/counts.jsonl" 2>/dev/null || echo null)
        if [[ "$count_ref" =~ ^[0-9]+$ ]] && [ "$count_now" != "$count_ref" ]; then
          status=invalid
          log "$engine : ${cap}MiB — _count=${count_now} après redémarrage (attendu ${count_ref}) : palier invalide, descente arrêtée"
        else
          local rc2=0 om=es
          if [ "$engine" = surch ]; then
            om=surch
            surch_conditions_record "fairab-$engine"
            ordered_sort_snapshot "$url" "surch-squeeze-$cap" before
          fi
          PASS_PROBE=$om timeout "$tmo" "${PIN[@]}" tsx "$LOAD_DRIVER" \
              --url "$url" --replay "$replay" --index "$INDEX" --out "$OUT/squeeze-$engine-$cap.json" \
              --concurrency "$CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds 1 || rc2=$?
          if [ "$engine" = surch ]; then ordered_sort_snapshot "$url" "surch-squeeze-$cap" after; fi
          errors=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$OUT/squeeze-$engine-$cap.json" 2>/dev/null || echo null)
          oom=$(docker inspect -f '{{.State.OOMKilled}}' "fairab-$engine" 2>/dev/null || echo unknown)
          if [ "$rc2" = 124 ]; then
            # Délai du pilote dépassé : le palier n'a pas servi la charge dans
            # le délai. F3 : il compte comme un palier qui ne sert pas (la
            # descente s'arrête), jamais comme un passage.
            status=slow
          elif [ "$rc2" = 137 ] && [ "$oom" != "true" ]; then
            # 137 sans OOM du conteneur : le pilote a été tué sans rapport.
            status=slow
          elif [ "$rc2" = 0 ] && [ "${errors:-1}" = "0" ] && [ "$oom" != "true" ]; then
            status=pass
          else
            status=fail
          fi
        fi
        record_oom "fairab-$engine" "$engine-squeeze-$cap"
      else
        # démarrage impossible : OOM au boot (2) ou conteneur mort (3)
        oom=$(docker inspect -f '{{.State.OOMKilled}}' "fairab-$engine" 2>/dev/null || echo unknown)
        [ "$ready" = 2 ] && oom=true
        status=fail
        log "$engine : ${cap}MiB — le moteur ne démarre pas (état $ready, OOMKilled=$oom)"
      fi
    else
      transition_end restart "fairab-$engine"
      log "$engine : ${cap}MiB — conteneur refusé par docker"
    fi
    # F5 : un palier rattrapé par le démontage de fair-ab (fin du hold : le
    # conteneur ou le harnais ont disparu) est `aborted`, jamais `fail` — un
    # artefact du harnais ne doit pas fixer le plancher.
    if [ "$status" != pass ]; then
      if { [ -n "${FAB_PID:-}" ] && ! kill -0 "$FAB_PID" 2>/dev/null; } \
         || ! docker inspect -f '{{.Id}}' "fairab-$engine" >/dev/null 2>&1; then
        status=aborted
        log "$engine : ${cap}MiB — conteneur ou fair-ab disparus pendant le palier (fin du hold) : palier interrompu"
      fi
    fi
    wall=$(( $(date -u +%s) - start_s ))
    jq -nc --argjson cap "$cap" --argjson heap "$(( cap / 2 ))" --arg status "$status" \
      --argjson errors "$(printf '%s' "${errors:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
      --arg oom "$oom" --argjson wall "$wall" --argjson timeout "$tmo" \
      --argjson count "$(printf '%s' "${count_now:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
      --argjson expected "$(printf '%s' "${count_ref:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
      '{cap_mib:$cap, heap_mib:$heap, status:$status, errors:$errors, oom_killed:($oom=="true"), wall_s:$wall,
        driver_timeout_s:$timeout, count:$count, expected:$expected}' \
      >> "$ndjson"
    log "$engine : ${cap}MiB → $status (erreurs ${errors:-?}, OOM $oom, _count ${count_now}, ${wall}s)"
    transition_end squeeze "fairab-$engine"
    # Un palier qui ne sert pas (fail, slow) arrête la descente : le plancher
    # est le dernier palier PASSÉ. invalid/aborted l'arrêtent aussi, mais le
    # verdict lira alors un majorant (OPEN), pas un plancher.
    if [ "$status" != "pass" ]; then stopped_by=$status; break; fi
  done
  local floor all_passed lowest
  floor=$(jq -s '[.[] | select(.status == "pass") | .cap_mib] | min // null' "$ndjson" 2>/dev/null || echo null)
  lowest=$(jq -s '[.[].cap_mib] | min // null' "$ndjson" 2>/dev/null || echo null)
  # Aucun palier testé => `all_passed` n'est pas « vrai », il est inconnu : le
  # verdict doit voir OPEN, pas un plancher « tout est passé ».
  all_passed=$(jq -s 'if length == 0 then null else ([.[] | select(.status != "pass")] | length == 0) end' "$ndjson" 2>/dev/null || echo null)
  # `ladder_mib` en NOMBRES : la recette vérifie l'échelle, et le verdict
  # (autre voie) compare des planchers — une liste de chaînes s'y prêterait à
  # des comparaisons fausses.
  jq -s --arg engine "$engine" --argjson floor "$floor" --argjson lowest "$lowest" \
    --argjson all_passed "$all_passed" --argjson ladder "$(printf '%s\n' $ladder | jq -R 'tonumber' | jq -s -c .)" \
    --arg at "$(date -u +%FT%TZ)" --arg stopped "$stopped_by" \
    '{schema:"campaign-v1/squeeze", engine:$engine, at:$at, ladder_mib:$ladder,
      steps:., floor_mib:$floor, all_passed:$all_passed, tested_min_mib:$lowest,
      stopped_by:$stopped,
      floor_rule:"lowest cap with status=pass; a floor only when stopped_by is fail, slow or grid_end (review-fix3 F3), else an upper bound"}' \
    "$ndjson" > "$report" 2>/dev/null || log "$engine : écriture de $report impossible"
  log "$engine : plancher d'étranglement = ${floor} MiB (palier le plus bas testé ${lowest} MiB, arrêt : $stopped_by)"
  return 0
}

squeeze_summary() {
  # Résumé des deux planchers, pour le critère 2 du propriétaire (besoin contre
  # besoin, ratio surch/ES ≤ 0,50). Le verdict (autre voie) lit ce fichier.
  local es=$OUT/squeeze-es.json surch=$OUT/squeeze-surch.json
  [ -s "$es" ] || [ -s "$surch" ] || return 0
  jq -n --slurpfile es "$es" --slurpfile su "$surch" '
    def pick(f): (f | .[0] // {});
    {schema:"campaign-v1/squeeze-summary",
     engines:{es:(pick($es) | {floor_mib, all_passed, tested_min_mib, ladder_mib}),
              surch:(pick($su) | {floor_mib, all_passed, tested_min_mib, ladder_mib})},
     ratio:(if (pick($es).floor_mib != null and pick($su).floor_mib != null)
            then (pick($su).floor_mib / pick($es).floor_mib) else null end),
     target_max_ratio:0.5}' > "$OUT/squeeze-summary.json" 2>/dev/null \
    || log "résumé d'étranglement non écrit (fichier par moteur incomplet)"
}


# ---- preuves et emballage --------------------------------------------------
collect_evidence() {
  phase preuves
  # caps : derniers relevés cgroup de chaque conteneur mesuré, plus le résumé
  jq -s 'group_by(.label) | map(.[-1]) | {containers: ., mem_limit_requested: "'"$MEM_LIMIT"'", cpuset_requested: "'"$CPUSET"'"}' \
    "$OUT/caps.jsonl" > "$OUT/caps.json" 2>/dev/null || echo '{}' > "$OUT/caps.json"
  # R12 : la VM A nomme ses conteneurs autrement que la VM B. Ce fichier donne
  # la correspondance aux clés de `criteres.json` (`es`, `surch`,
  # `surch_restaure`), pour que le verdict trouve un conteneur quand il en
  # existe un — sans quoi C1 et P3 restaient OPEN sur la VM des mesures.
  jq -n '{schema:"campaign-v1/containers", role:"a",
          conteneurs:{es:["fairab-es"], surch:["fairab-surch"], surch_restaure:["fairab-restore"]}}' \
    > "$OUT/containers.json"
  # fix3 : les fichiers que verdict.mjs lit sous CES noms et CES schémas. La VM A
  # écrivait `cache-stats.jsonl` (le verdict lit `cache-stats.json`, `legs[]`) et
  # seulement `load-corpus.sha256` (le verdict lit `load-corpus-provenance.json`) :
  # G0 restait OPEN sur la VM des mesures quelle que soit la preuve.
  if [ -s "$OUT/cache-stats.jsonl" ]; then
    jq -s '{schema:"bench.cache-stats.v1", legs:.,
            measured:([.[] | select(.measured == true)] | length),
            informative:([.[] | select(.measured == false)] | length)}' \
      "$OUT/cache-stats.jsonl" > "$OUT/cache-stats.json" 2>/dev/null \
      || log "cache-stats.json non écrit"
  fi
  if [ -s "$LOAD" ]; then
    jq -nc --arg sha "$(sha256sum "$LOAD" | cut -d' ' -f1)" --argjson sets "$SETS" \
      --argjson bytes "$(wc -c < "$LOAD")" \
      '{schema:"bench.load-corpus.v1", source:"generated-here", sha256:$sha, sets:$sets, seed:42, bytes:$bytes}' \
      > "$OUT/load-corpus-provenance.json" 2>/dev/null || log "load-corpus-provenance.json non écrit"
  fi
  ordered_sort_summary || true
  surch_image_record || true
  # R18 : dernier état OOM connu de chaque conteneur mesuré.
  record_oom fairab-es es-final
  record_oom fairab-surch surch-final
  record_oom fairab-restore surch-restore-final
  # review-fix3 F2 : horodatage ISO, pour que le verdict place chaque ligne dans
  # une phase (un OOM d'étranglement est rapporté, pas imputé au service).
  { timeout 60 dmesg --time-format=iso 2>/dev/null || timeout 60 dmesg 2>/dev/null; } \
    | grep -iE 'out of memory|oom-kill|killed process' > "$OUT/dmesg-oom.txt" 2>/dev/null || true
  # review-fix3 F1 : les fichiers que verdict.mjs lit sous CES noms et schémas.
  #  - counts.json : {checks:[{engine, index, leg, count, expected}]} ; expected =
  #    compte du corpus noté au manifeste (null s'il est inconnu : OPEN).
  local expected_n
  expected_n=$(expected_docs)
  if [ -s "$OUT/counts.jsonl" ]; then
    jq -s --argjson e "$(printf '%s' "$expected_n" | jq -c '. // null' 2>/dev/null || echo null)" \
      '{schema:"bench.counts.v1", expected:$e,
        checks:[.[] | select(.leg | test("squeeze") | not) | {engine, index, leg, t, count, expected:$e}],
        note:"squeeze-step counts stay in counts.jsonl and in squeeze-<engine>.json (P3 step validity, review-fix3 F6)"}' \
      "$OUT/counts.jsonl" > "$OUT/counts.json" 2>/dev/null || log "counts.json non écrit"
  fi
  #  - memoire.json : agrégat de l'échantillonneur (caps, steal, écarts, anon).
  if [ -s "$OUT/sampler.ndjson" ] && [ -s "$IN/scripts/memoire.mjs" ]; then
    timeout 600 node "$IN/scripts/memoire.mjs" --sampler "$OUT/sampler.ndjson" --transitions "$OUT/transitions.ndjson" \
      --mem-disponible-unite "${MEM_DISPO_UNITE:-kio}" --out "$OUT/memoire.json" > /dev/null 2>"$OUT/memoire.err" \
      || log "memoire.json non écrit (voir memoire.err)"
  fi
  #  - manifest-check.json : bilan JSON de manifest-verify (bootstrap.sh l'écrit
  #    sur la VM ; un runner lancé seul, en répétition, l'écrit ici).
  if [ ! -s "$OUT/manifest-check.json" ] && [ -s "$IN/scripts/manifest-verify.mjs" ] && [ -s "$IN/manifest.json" ]; then
    timeout 1800 node "$IN/scripts/manifest-verify.mjs" "$IN" "$IN/manifest.json" --quiet \
        --require-images=a --json "$OUT/manifest-check.json" > "$OUT/manifest-check.txt" 2>&1 \
      || log "manifest-verify : écart (voir manifest-check.json)"
  fi
  df -h > "$OUT/df.txt" 2>&1 || true
  df -h "$OUT" >> "$OUT/df.txt" 2>&1 || true
  {
    echo "host: $(hostname -s 2>/dev/null || hostname)"
    echo "at: $(date -u +%FT%TZ)"
    echo "kernel: $(uname -r)"
    echo "docker: $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)"
    echo "node: $(node --version 2>/dev/null || echo unknown)"
    echo "tsx: $(tsx --version 2>/dev/null | head -1 || echo unknown)"
    echo "zstd: $(zstd --version 2>/dev/null | head -1 || echo unknown)"
    echo "surch image: $SURCH_IMAGE $(docker image inspect -f '{{.Id}}' "$SURCH_IMAGE" 2>/dev/null || echo absent) (pin $(jq -r '.surch.pinnedDigest // .surch.digest // "absent"' "$IN/manifest.json" 2>/dev/null || echo absent), voir surch-image.json)"
    echo "surch toggles: SURCH_FUZZY_UNION/SURCH_ORDERED_SORT unset (stripped from runner env: ${SURCH_TOGGLES_STRIPPED:-none})"
    echo "es image: $ES_IMAGE $(docker image inspect -f '{{.Id}}' "$ES_IMAGE" 2>/dev/null || echo absent)"
    echo "run id: $RUN_ID"
    echo "snapshot: $SNAP_REPO/$SNAP_NAME base_path=$S3_BASE_PATH"
    echo "pin cpus (driver/sampler): ${PIN_CPUS:-none} | engine cpuset: $CPUSET"
    echo "corpus: $(stat -c %s "$CORPUS" 2>/dev/null || echo absent) octets"
    echo "mapping: $(sha256sum "$MAPPING" 2>/dev/null | cut -d' ' -f1 || echo absent)"
    echo "manifest: $(sha256sum "$IN/manifest.json" 2>/dev/null | cut -d' ' -f1 || echo absent)"
  } > "$OUT/versions.txt"
}

finalize() {
  local marker=$1
  # W1-02 : une seule sortie. `FINALIZED` empêche l'emballage en double (trap
  # ERR puis trap EXIT, par exemple).
  [ "$FINALIZED" = "1" ] && return 0
  FINALIZED=1
  trap - ERR TERM INT
  # review-fix3 F4 : le finalize du runner et stop.sh (couche 3) ne doivent
  # jamais emballer ni pousser en même temps. stop.sh prend `$RUN/stop.lock` ;
  # le runner le prend aussi, sans attendre. S'il est déjà tenu, c'est stop.sh
  # qui emballe : le runner n'en fait rien (pas de double poussée des mêmes clés).
  # exec-rehearsal (L1) : un verrou IMPOSSIBLE À OUVRIR n'est pas un verrou
  # tenu. Avant, l'échec de `exec 8>>` faisait échouer `flock -n 8` et le
  # runner s'abstenait : aucune archive, aucun marqueur. Si le fichier ne
  # s'ouvre pas, stop.sh ne peut pas le tenir non plus : le runner emballe.
  if command -v flock >/dev/null 2>&1; then
    mkdir -p "$RUN" 2>/dev/null || true
    if { exec 8>>"$RUN/stop.lock"; } 2>/dev/null; then
      if ! flock -n 8 2>/dev/null; then
        log "stop.sh tient $RUN/stop.lock : c'est lui qui emballe et pousse, le runner s'abstient"
        PACK_RC=0
        return 0
      fi
    else
      log "verrou $RUN/stop.lock impossible à ouvrir : emballage sans verrou (stop.sh ne peut pas le tenir non plus)"
    fi
  fi
  # R5 : le fichier d'environnement du conteneur surch porte les clés S3
  # vivantes. Il disparaît AVANT l'emballage : une archive ne doit jamais
  # pouvoir le contenir, même si $RUN passait sous $OUT. pack.sh, lui, met en
  # quarantaine et continue au lieu de perdre la campagne.
  if [ -n "${SURCH_ENV:-}" ] && [ -e "$SURCH_ENV" ]; then
    rm -f -- "$SURCH_ENV"
    log "fichier d'environnement surch supprimé avant l'emballage (R5)"
  fi
  # exec-rehearsal §8 : une transition restée ouverte ne marque plus rien.
  rm -f "$OUT/transition" "$OUT/transition.part"
  phase pack
  squeeze_summary || true
  collect_evidence || log "collecte des preuves partielle"
  local flags=() attempt
  [ "$marker" = PARTIAL ] && flags+=(--partial)
  # W1-09 : trois tentatives avec attente croissante, puis un second canal
  # (curl sigv4), et seulement ensuite l'aveu d'échec. Un `pack.sh` raté ne
  # doit pas emporter les preuves avec la VM.
  PACK_RC=1
  for attempt in 1 2 3; do
    if REASON="$REASON" timeout "$T_PACK" bash "$IN/scripts/pack.sh" --role "$ROLE_ARG" \
         --reason "${REASON:-}" "${flags[@]}"; then
      PACK_RC=0
      break
    fi
    log "pack.sh en échec (essai $attempt/3, voir $OUT/pack)"
    [ "$attempt" -lt 3 ] && sleep $((attempt * RETRY_BACKOFF_S))
  done
  if [ "$PACK_RC" != "0" ]; then
    log "pack.sh a échoué trois fois : second canal (curl sigv4)"
    if curl_push_results; then
      PACK_RC=0
      log "poussée de secours par curl : réussie"
    else
      log "poussée de secours par curl : échouée — un marqueur FAILED.json reste tenté"
      write_failed_marker || true
      curl_push_results failed_only || true
      PUSH_FAILED=1
    fi
  fi
  # F4/F12 : sentinelle relue par stop.sh — preuves parties, pas de second
  # emballage (le minuteur de la couche 3 ou le `wait || die` de bootstrap.sh).
  if [ "$PACK_RC" = "0" ] && [ "${PUSH_FAILED:-0}" != "1" ]; then
    printf '%s %s\n' "$marker" "$(date -u +%FT%TZ)" > "$RUN/pushed" 2>/dev/null || true
  fi
  if [ "$POWEROFF" = "1" ] && [ "${PUSH_FAILED:-0}" != "1" ]; then
    sync
    guarded_poweroff "couche 4 = suppression par k8s"
  elif [ "${PUSH_FAILED:-0}" = "1" ]; then
    # W1-09 : rien n'est parti. On n'éteint pas : la VM reste lisible par un
    # opérateur jusqu'au minuteur k8s (couche 4), qui la supprimera de toute
    # façon. Alerte explicite dans le journal.
    log "PAS d'extinction : aucune preuve n'a quitté la VM. Un opérateur peut la relever (couche 4 = minuteur k8s)"
  else
    log "--no-poweroff : la VM reste allumée pour le diagnostic"
  fi
}

curl_push_results() {
  # W1-09 : second canal de poussée. `fail_only` pousse seulement les fichiers
  # d'échec (FAILED.json). Ne lit les clés que par fichier mode 600, supprimé
  # aussitôt ; ne les affiche jamais.
  local mode=${1:-all} role=$ROLE_ARG rcfile=$RUN/.curlrc.push f base ok=0
  [ -s "$S3_ENV_FILE" ] || { log "curl : $S3_ENV_FILE absent, poussée de secours impossible"; return 1; }
  ( umask 077
    # shellcheck disable=SC1090
    . "$S3_ENV_FILE"
    printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:%s:s3"\n' \
      "${BENCH_S3_ACCESS_KEY:-}" "${BENCH_S3_SECRET_KEY:-}" "$S3_REGION" > "$rcfile" ) || return 1
  # shellcheck disable=SC1090
  . "$S3_ENV_FILE"
  [ -n "${BENCH_S3_BUCKET:-}" ] || { rm -f "$rcfile"; return 1; }
  base="${S3_ENDPOINT%/}/$BENCH_S3_BUCKET/$S3_PREFIX/results/$role"
  local -a files=()
  if [ "$mode" = "failed_only" ]; then
    files=("$OUT/pack/FAILED.json")
  else
    for f in "$OUT"/pack/*.tar.zst "$OUT"/pack/*.tar.zst.sha256 "$OUT"/pack/DONE.json "$OUT"/pack/PARTIAL.json; do
      [ -s "$f" ] && files+=("$f")
    done
    [ "${#files[@]}" -gt 0 ] || files=("$OUT/pack/FAILED.json")
  fi
  for f in "${files[@]}"; do
    [ -s "$f" ] || continue
    local try
    for try in 1 2 3; do
      if timeout 900 curl -fsS --retry 2 --connect-timeout 30 --max-time 600 -K "$rcfile" \
           -T "$f" "$base/$(basename "$f")" >/dev/null 2>&1; then
        ok=$((ok + 1))
        log "curl : poussé $(basename "$f")"
        break
      fi
      [ "$try" -lt 3 ] && sleep $((try * RETRY_BACKOFF_S))
    done
  done
  rm -f "$rcfile"
  [ "$ok" -gt 0 ]
}

write_failed_marker() {
  local role=$ROLE_ARG
  mkdir -p "$OUT/pack"
  jq -nc --arg role "$role" --arg at "$(date -u +%FT%TZ)" --arg reason "${REASON:-run failed}" \
    --arg phase "$(cat "$OUT/phase" 2>/dev/null || echo unknown)" \
    '{marker:"FAILED", role:$role, at:$at, reason:$reason, phase:$phase,
      evidence_complete:false,
      note:"push failed three times through pack.sh and through curl; the VM is left running for an operator"}' \
    > "$OUT/pack/FAILED.json" 2>/dev/null || return 1
  log "marqueur FAILED.json écrit localement (poussée tentée)"
}

on_error() {
  local rc=$? line=${1:-?}
  [ "$FINALIZED" = "1" ] && exit "$rc"
  REASON=${REASON:-"failed in phase $(cat "$OUT/phase" 2>/dev/null || echo ?) (rc=$rc, line=$line)"}
  log "échec en phase $(cat "$OUT/phase" 2>/dev/null || echo ?) (code $rc, ligne $line) : emballage en PARTIAL"
  exit "$rc"
}

on_signal() {
  # W1-08 : le veilleur inscrit sa raison dans $RUN/stop-reason AVANT d'envoyer
  # le signal. La relire ici, c'est ce qui fait que le PARTIAL dit « échéance
  # atteinte » et pas « signal » — la cause est ce qui rend un PARTIAL utile.
  local sig=${1:-TERM} why
  why=$(cat "$RUN/stop-reason" 2>/dev/null || true)
  REASON=${REASON:-${why:-"terminated by $sig in phase $(cat "$OUT/phase" 2>/dev/null || echo ?)"}}
  log "signal $sig en phase $(cat "$OUT/phase" 2>/dev/null || echo ?) : emballage et poussée"
  exit 143
}

# exec-rehearsal (L1) : une sortie anormale (die, TERM) laissait vivre le
# veilleur (`sleep` jusqu'à T0+6:30, puis TERM à un pid peut-être réutilisé),
# le sampler (écrit sans fin dans $OUT, y compris pendant l'emballage) et le
# fair-ab.sh en hold (il démonte `fairab-*` à la fin de son `sleep $HOLD` :
# les conteneurs d'une exécution suivante du même nom). Constaté sur la
# station : 2 veilleurs, 2 samplers et un fair-ab orphelins après deux
# répétitions L1, plus ceux des recettes. Sur la VM l'extinction les tuait ;
# en --no-poweroff / --local, rien.
stop_background() {
  if [ -n "${WATCHDOG_PID:-}" ]; then
    pkill -TERM -P "$WATCHDOG_PID" 2>/dev/null || true
    kill "$WATCHDOG_PID" 2>/dev/null || true
    WATCHDOG_PID=
  fi
  stop_sampler || true
}
end_fair_ab_hold() {
  [ -n "${FAB_PID:-}" ] || return 0
  if kill -0 "$FAB_PID" 2>/dev/null; then
    pkill -f "^sleep $HOLD\$" || true
    local _
    for _ in $(seq 1 60); do kill -0 "$FAB_PID" 2>/dev/null || break; sleep 1; done
    if kill -0 "$FAB_PID" 2>/dev/null; then
      log "fair-ab.sh (pid $FAB_PID) vivant 60 s après la fin du hold : TERM"
      kill -TERM "$FAB_PID" 2>/dev/null || true
    fi
  fi
  FAB_PID=
}

on_exit() {
  local rc=$?
  trap - ERR TERM INT EXIT
  # Sampler arrêté AVANT l'emballage : sampler.ndjson est fermé quand
  # memoire.mjs le lit et quand pack.sh l'archive.
  stop_background
  if [ "$FINALIZED" != "1" ]; then
    REASON=${REASON:-"runner exited (rc=$rc) in phase $(cat "$OUT/phase" 2>/dev/null || echo ?)"}
    finalize PARTIAL || true
  fi
  end_fair_ab_hold
  cleanup || true
  exit "$rc"
}

watchdog() {
  # W1-08 : couche 2. L'échéance ne filtrait que les paliers d'étranglement :
  # les délais par phase pouvaient additionner ~9,7 h alors que le minuteur de
  # la couche 3 coupe à T0+7:00 (et poussait mal, W1-03). Ici un veilleur
  # indépendant écrit la raison et envoie TERM au runner, dont le trap EXIT
  # emballe et pousse en PARTIAL.
  local pid=$$ left
  left=$(( RUN_DEADLINE_EPOCH - $(date -u +%s) ))
  if [ "$left" -le 0 ]; then
    log "veilleur : échéance déjà passée au démarrage"
    return 0
  fi
  log "veilleur : TERM à pid $pid dans ${left}s ($(date -u -d "@$RUN_DEADLINE_EPOCH" +%FT%TZ))"
  sleep "$left" || true
  log "veilleur : échéance atteinte (T0+$(( RUN_A_DEADLINE_S / 60 )) min) — arrêt et emballage"
  printf 'deadline T0+%ss\n' "$RUN_A_DEADLINE_S" > "$RUN/stop-reason" 2>/dev/null || true
  # review-fix3 F4 : bash ne lance le trap qu'au retour de la commande au premier
  # plan. Les jambes longues tournent sous `timeout` (charge 2 700 s,
  # restauration 4 500 s), et GNU timeout se place dans son propre groupe : ni le
  # TERM au runner ni le kill de groupe de stop.sh ne les atteignent. On termine
  # donc d'abord les `timeout` enfants DIRECTS du runner (chacun relaie TERM à
  # sa commande et rend la main), puis le runner. Ni le sampler, ni `tee`, ni ce
  # veilleur ne sont visés (`-x timeout`).
  pkill -TERM -P "$pid" -x timeout 2>/dev/null || true
  REASON="run deadline reached (T0+$(( RUN_A_DEADLINE_S / 60 )) min)" kill -TERM "$pid" 2>/dev/null || true
}

PACK_RC=0
FINALIZED=0
PUSH_FAILED=0
ROLE_ARG=${VM_ROLE:-a}
case "$ROLE_ARG" in a|b|c) ;; *) die "VM_ROLE invalide ('$ROLE_ARG') : les clés S3 en dépendent (W1-06)" ;; esac
trap 'on_error $LINENO' ERR
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap on_exit EXIT

# ---- déroulé ---------------------------------------------------------------
preflight
load_s3
write_surch_env
if phase_enabled boot; then
  prepare_corpus
fi
# Le veilleur démarre AVANT le premier travail long : c'est lui qui garantit
# qu'on emballe avant le minuteur de la couche 3.
watchdog &
WATCHDOG_PID=$!
start_sampler
prepare_load_driver
prepare_load
for engine in $ENGINES; do
  if phase_enabled "$engine-index"; then run_engine "$engine"; fi
done
if [ "$S3_ON" = 1 ] && phase_enabled surch-restore; then
  restore_surch
else
  log "restauration : sautée (S3 désactivé ou phase exclue)"
fi
stop_background
finalize DONE
exit "$PACK_RC"
