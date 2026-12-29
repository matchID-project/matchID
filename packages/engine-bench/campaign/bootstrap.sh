#!/usr/bin/env bash
# bootstrap.sh — charge utile cloud-init d'une VM de campagne (campaign v1).
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B1) et §4, et
# revue globale R3, R4, R6, R8, R10, R11.
#
# Une VM de campagne ne reçoit aucune connexion : elle démarre, se prépare,
# exécute `run-<role>.sh` et s'éteint. Ce script est donc le seul point
# d'entrée, et il doit pouvoir être rejoué sans dommage (cloud-init peut le
# relancer, une reprise après incident aussi) : chaque étape est marquée dans
# `$RUN/steps/` et sautée si sa marque existe, sauf `--force`.
#
#   VM_ROLE=a bash bootstrap.sh             prépare puis exécute scripts/run-a.sh
#   VM_ROLE=a bash bootstrap.sh --dry-run   affiche les étapes, ne touche à rien
#   bash bootstrap.sh --emit-helpers=<dir>  écrit stop.sh et le modèle de curlrc
#   bash bootstrap.sh --check-s3env         teste l'attente de /etc/bench/s3.env
#   bash user-data-<slot>.sh --check-output list only, before ordering the VM
#   bash bootstrap.sh --rehearse-pair      staged sample on Scaleway or kiri
#   bash bootstrap.sh --rehearse-monthly   paired, full frozen monthly inputs
#   bash bootstrap.sh --rehearse-scale     private kiri scale input, via scale-rehearsal.sh
#   BENCH_ROOT=<dir> bash bootstrap.sh --image-check
#                                           contrôle l'identité des images du
#                                           manifeste (mode de recette, sans
#                                           root ni docker load)
#   bash bootstrap.sh --image-select=<manifest.json>
#                                           liste (étiquette, fichier) des images
#                                           que l'étape images chargerait ; sort
#                                           en 3 si aucune (garde-fou de bundle.sh)
#   bash bootstrap.sh --force               refait toutes les étapes
#
# Charge utile du user-data (revue R4 : ni binaire, ni secret) :
#   - ce script, `VM_ROLE`, `RUN_MAX_S` ;
#   - `MANIFEST_SHA256` et `TOOLCHAIN_SHA256`, empreintes attendues ;
#   - `S3_PREFIX`, `S3_ENDPOINT`, `S3_REGION`.
# Contrat d'export (revue W1-21) : ces variables sont EXPORTÉES par le
# user-data, sinon `run-*.sh` et `stop.sh` ne les voient pas. `bundle.sh` écrit
# le fichier exact à coller (`user-data-<role>.sh`) et son sha256 ; il commence
# par `export VM_ROLE=… MANIFEST_SHA256=… TOOLCHAIN_SHA256=… S3_PREFIX=…`.
# `bootstrap.sh` réécrit de toute façon `$RUN/bench.env` (mode 600) à l'étape
# `layout`, et c'est ce fichier que lisent `stop.sh`, `pack.sh` et `run-a.sh` :
# le user-data n'est donc plus la seule source du rôle.
# L'outillage (node 22, tsx, s5cmd, 55 Mo) n'est plus livré dans le user-data :
# il est téléchargé depuis le bucket par le curl d'Ubuntu (`--aws-sigv4`, clés
# dans un fichier de configuration mode 600 sous $RUN, jamais en argv), puis
# vérifié par `TOOLCHAIN_SHA256`. Le user-data d'une VM Scaleway reste ainsi à
# quelques kilo-octets, loin de la limite des clouds (16–256 Ko).
#
# Ce que k8s doit fournir à côté de ce script (campaign-v1/k8s-request.md,
# contrat de la revue R6) :
#   - `/etc/bench/s3.env`, mode 600, root : noms BENCH_S3_ACCESS_KEY,
#     BENCH_S3_SECRET_KEY, BENCH_S3_BUCKET (+ BENCH_S3_ENDPOINT facultatif),
#     livré APRÈS le boot (`install -m 600`), pas par `write_files`, et dans les
#     300 s : sans aucune poussée S3 à cette borne, la sentinelle éteint la VM ;
#   - le bucket, la clé et le minuteur de destruction (B13).
# Slots M require an fstab UUID, live Docker and containerd on that volume,
# and RequiresMountsFor=/srv/bench in both systemd units before admission.
# Prepare these before starting the payload. Never guess or format a device.
#
# Ordre des étapes (revue R11) : arborescence, minuteur, paquets, secret S3,
# outillage, entrées, images, exécution. `stop.sh` est écrit et le minuteur de
# la couche 3 armé avant tout accès réseau, et un trap ERR passe par `stop.sh` :
# une étape ratée pousse un PARTIAL nommant l'étape, puis éteint.
#
# Aucun chemin n'est écrit hors de /srv/bench, et rien n'est écrit dans /tmp
# (TMPDIR et XDG_RUNTIME_DIR pointent sur /srv/bench/run, ce dernier pour que le
# verrou de fair-ab.sh, `${XDG_RUNTIME_DIR:-/tmp}/fair-ab.lock`, ne tombe pas
# dans le répertoire mondial).
# `-E` (errtrace) est indispensable : tout le travail se fait dans des
# fonctions (`run_one` → `step_*`), et sans `-E` le trap ERR ne se déclenche
# PAS pour une commande ratée dans une fonction (revue W1-02). Sans lui, une
# étape ratée sortait sans `stop.sh`, sans PARTIAL, sans BOOT.json.
if [[ ${BENCH_PROFILE:-} == reframe ]]; then
  exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/boot-check.mjs" "$@"
fi
set -Eeuo pipefail
export LC_ALL=C

# cloud-init ne pose pas HOME (`cloud-final.service` n'a pas de `User=`, et
# systemd ne renseigne HOME que pour ces unités) : `fair-ab.sh@d209516:32` lit
# `${HOME}` sous `set -u` et meurt sur `HOME: unbound variable` (revue W1-05).
# On le pose ici, avant tout appel, et `bench.env` le transmet aux runners.
export HOME=${HOME:-/root}

# Départ du script en secondes d'uptime : l'horloge murale peut sauter quand NTP
# se cale au premier démarrage, pas celle-ci.
read -r BOOT_T0 _ < /proc/uptime; BOOT_T0=${BOOT_T0%%.*}
BOOT_T0_UTC=$(date -u +%FT%TZ)

ROOT=${BENCH_ROOT:-/srv/bench}
IN=$ROOT/in
OUT=$ROOT/out
RUN=$ROOT/run
STATE=$RUN/steps
TRUSTED=$RUN/bootstrap-trusted
STOP_SCRIPT=$IN/stop.sh
PAYLOAD=${PAYLOAD:-$RUN/toolchain.tar.zst}
S3_ENV_FILE=${S3_ENV_FILE:-/etc/bench/s3.env}
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
S3_REGION=${S3_REGION:-fr-par}
S3_PREFIX=${S3_PREFIX:-campaign-v1}
# run C (run-c-readme.md) : préfixe NEUF pour la VM (manifeste, objets nouveaux
# ou changés, résultats) ; les objets repris tels quels restent sous le préfixe
# de base, jamais réécrits. Vide = un seul préfixe (VM A et B). Les clés de
# l'outillage et du corpus viennent du user-data (bundle.sh --base-prefix) :
# chacun vit dans la couche où bundle.sh l'a laissé.
S3_BASE_PREFIX=${S3_BASE_PREFIX:-}
TOOLCHAIN_KEY=${TOOLCHAIN_KEY:-$S3_PREFIX/toolchain.tar.zst}
CORPUS_KEY=${CORPUS_KEY:-$S3_PREFIX/corpus/deces-28M.ndjson.zst}
VM_ROLE=${VM_ROLE:-}
VM_SLOT=${VM_SLOT:-}
if [ -n "$VM_SLOT" ]; then
  [[ "$VM_SLOT" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { printf '[bootstrap] VM_SLOT invalide (%s)\n' "$VM_SLOT" >&2; exit 2; }
fi
VM_NEEDS_CORPUS_ZST=${VM_NEEDS_CORPUS_ZST:-1}
VM_ENGINE_FILTER=${VM_ENGINE_FILTER:-}
M_SNAP_SUBDIR=${M_SNAP_SUBDIR:-}
is_hi_role() { [ "${1:-$VM_ROLE}" = h ] || [ "${1:-$VM_ROLE}" = i ] || [ "${1:-$VM_ROLE}" = j ]; }
slot_or_role() { printf '%s\n' "${VM_SLOT:-${VM_ROLE:-?}}"; }
if is_hi_role; then STOP_SCRIPT=$TRUSTED/stop.sh; fi
# Empreintes attendues, fournies par le user-data (revue R4). `ALLOW_UNPINNED=1`
# n'existe que pour rejouer le chemin en local (L1) sans user-data : il est
# inscrit dans image-identity.json.
MANIFEST_SHA256=${MANIFEST_SHA256:-}
TOOLCHAIN_SHA256=${TOOLCHAIN_SHA256:-}
ALLOW_UNPINNED=${ALLOW_UNPINNED:-0}
# Répétition assumée sur un préfixe déjà utilisé (revue W1-06) : par défaut,
# si `results/<slot>/` ou `snap/<...>/` porte déjà quelque chose, l'ancien
# contenu est archivé sous `results-stale/<RUN_ID>-prepass/` (copie serveur,
# vérification intégrale clé+taille des deux côtés, puis seulement
# suppression des originaux vérifiés) avant de continuer ; si l'archivage
# échoue, on refuse de démarrer comme avant — un marqueur ou un snapshot
# d'une passe antérieure coûterait la VM.
# Attente du secret S3 livré après le boot (revue R6).
S3ENV_WAIT_S=${S3ENV_WAIT_S:-900}
S3ENV_POLL_S=${S3ENV_POLL_S:-15}
# Budget d'exécution avant que la couche 3 (systemd-run) ne coupe (revue R8) :
# VM A = T0+7:00, VM B = T0+7:30. Le runner garde une échéance plus courte
# (couche 2) et la destruction k8s reste à T0+8:00 / T0+9:00.
unset ROLE_RUN_MAX_S
case "$VM_ROLE" in
  a) ROLE_RUN_MAX_S=25200 ;;
  b) ROLE_RUN_MAX_S=27000 ;;
  # run-c : confirmation réduite (~5 h), run-c-readme.md ; run-c.sh retire la
  # durée du boot (C_BOOT_MARGIN_S) pour son échéance.
  c) ROLE_RUN_MAX_S=18900 ;;
  # run-d : seconde confirmation (~5 h), run-d-readme.md ; même budget que C.
  d) ROLE_RUN_MAX_S=18900 ;;
  # run-e : troisième confirmation (8 h au plus), run-e-readme.md.
  e) ROLE_RUN_MAX_S=28800 ;;
  g) ROLE_RUN_MAX_S=21600 ;;
  h) ROLE_RUN_MAX_S=12000 ;;
  i) ROLE_RUN_MAX_S=9000 ;;
  j) ROLE_RUN_MAX_S=9600 ;;
esac
RUN_MAX_S=${RUN_MAX_S:-${ROLE_RUN_MAX_S:-21600}}
NO_STOP=${NO_STOP:-0}
MODE=run
EMIT_DIR=
SELECT_MANIFEST=
CURL_CONFIG=$RUN/curlrc
CURRENT_STEP=

DRY=0
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    --force) FORCE=1 ;;
    --check-s3env) MODE=check-s3env ;;
    --check-output) MODE=check-output ;;
    --rehearse-pair|--rehearse-monthly|--rehearse-scale) MODE=${arg#--} ;;
    --emit-helpers=*) MODE=emit-helpers; EMIT_DIR=${arg#*=} ;;
    --image-check) MODE=image-check ;;
    --image-select=*) MODE=image-select; SELECT_MANIFEST=${arg#*=} ;;
    -h|--help) sed -n '2,52p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'usage : [VM_ROLE=a|b|c|d|e|g|h|i|j] %s [--dry-run] [--force] [--check-s3env] [--emit-helpers=<dir>] [--image-check] [--image-select=<manifest>]\n' "$0" >&2; exit 2 ;;
  esac
done
if [ "$MODE" = emit-helpers ] && [ -z "$EMIT_DIR" ]; then
  printf 'usage : %s --emit-helpers=<dir>\n' "$0" >&2
  exit 2
fi

log() { printf '[bootstrap %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

# ---- arrêt de sécurité (couche 3) ------------------------------------------
# Toute sortie en erreur passe par ici : raison inscrite dans $RUN/stop-reason,
# puis stop.sh (emballage PARTIAL, poussée, extinction). `NO_STOP=1` sert aux
# recettes, qui ne peuvent pas éteindre la machine.
FAIL_STOP_DONE=0
IN_ERROR=0
fail_stop() {
  local reason=${1:-"bootstrap failure"}
  # Deux appels concurrents de stop.sh (le minuteur de la couche 3 et nous)
  # écrivent le même $OUT/pack et poussent deux archives (revue W1-10). Si le
  # minuteur a déjà écrit sa raison, il tient le verrou : on ne double pas.
  [ "$FAIL_STOP_DONE" = "1" ] && return 0
  FAIL_STOP_DONE=1
  log "ARRÊT : $reason"
  mkdir -p "$RUN" 2>/dev/null || true
  if [ -s "$RUN/stop-reason" ] && [ "$NO_STOP" != "1" ]; then
    log "une raison d'arrêt existe déjà ($(cat "$RUN/stop-reason" 2>/dev/null)) : le minuteur a pris la main, pas de second stop.sh"
    exit 1
  fi
  printf '%s\n' "$reason" > "$RUN/stop-reason" 2>/dev/null || true
  if [ "$NO_STOP" = "1" ] || [ "$DRY" = "1" ]; then
    log "stop.sh non exécuté (NO_STOP/DRY) : raison=$reason"
    exit 3
  fi
  # `bash <script>` et non `<script>` : les bits d'exécution ne survivent pas
  # au bucket S3 (revue W1-04), et stop.sh doit marcher même si le chmod de
  # l'étape `inputs` n'a pas eu lieu.
  if is_hi_role; then
    install -d -m 700 "$TRUSTED"
    write_stop_sh "$TRUSTED"
  fi
  if [ -s "$STOP_SCRIPT" ]; then
    REASON="$reason" BENCH_ROOT="$ROOT" VM_ROLE="$VM_ROLE" bash "$STOP_SCRIPT" || true
  fi
  exit 1
}
die() { log "FAIL: $*"; fail_stop "step ${CURRENT_STEP:-?}: $*"; }

on_error() {
  local rc=$? line=${1:-?}
  [ "${IN_ERROR:-0}" = "1" ] && exit "$rc"
  IN_ERROR=1
  log "échec (code $rc) dans l'étape ${CURRENT_STEP:-?} (ligne $line)"
  fail_stop "bootstrap failed in step ${CURRENT_STEP:-?} (rc=$rc, line=$line)"
}

# ---- secret S3 : lecture, URL, curl signé ----------------------------------
# Les valeurs ne sont jamais affichées, jamais mises en argv : elles vivent
# dans un fichier de configuration curl mode 600 sous $RUN.
BENCH_S3_BUCKET=
curl_config_ready=0
load_s3_env() {
  [ -s "$S3_ENV_FILE" ] || die "secret S3 absent : $S3_ENV_FILE (k8s, mode 600)"
  # shellcheck disable=SC1090
  . "$S3_ENV_FILE"
  : "${BENCH_S3_ACCESS_KEY:?nom absent du secret : BENCH_S3_ACCESS_KEY}"
  : "${BENCH_S3_SECRET_KEY:?nom absent du secret : BENCH_S3_SECRET_KEY}"
  : "${BENCH_S3_BUCKET:?nom absent du secret : BENCH_S3_BUCKET}"
  case "${BENCH_S3_ACCESS_KEY}${BENCH_S3_SECRET_KEY}" in
    *'"'*|*'\'*|*'
'*) die "secret S3 avec guillemet, antislash ou saut de ligne : refusé (curlrc)" ;;
  esac
  export AWS_ACCESS_KEY_ID=$BENCH_S3_ACCESS_KEY
  export AWS_SECRET_ACCESS_KEY=$BENCH_S3_SECRET_KEY
  export AWS_REGION=$S3_REGION
  export AWS_DEFAULT_REGION=$S3_REGION
}

write_curl_config() {
  [ "$curl_config_ready" = "1" ] && return 0
  load_s3_env
  ( umask 077
    printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:%s:s3"\n' \
      "$BENCH_S3_ACCESS_KEY" "$BENCH_S3_SECRET_KEY" "$S3_REGION" > "$CURL_CONFIG" ) \
    || die "écriture de $CURL_CONFIG impossible"
  chmod 600 "$CURL_CONFIG"
  curl_config_ready=1
}

s3_url() { printf '%s/%s/%s' "${S3_ENDPOINT%/}" "$BENCH_S3_BUCKET" "$1"; }

# s3_get <clé> <destination> <délai max en s>
s3_get() {
  local key=$1 dest=$2 max=${3:-600}
  write_curl_config
  timeout "$((max + 60))" curl -fsS --retry 3 --retry-delay 5 --connect-timeout 30 --max-time "$max" \
    -K "$CURL_CONFIG" -o "$dest.part" "$(s3_url "$key")" \
    || { rm -f "$dest.part"; return 1; }
  mv "$dest.part" "$dest"
}

# s3_put <fichier> <clé> [délai max en s]
s3_put() {
  local src=$1 key=$2 max=${3:-300}
  write_curl_config
  timeout "$((max * 2))" curl -fsS --retry 3 --retry-delay 5 --connect-timeout 30 --max-time "$max" \
    -K "$CURL_CONFIG" -T "$src" "$(s3_url "$key")" >/dev/null || return
  # Lu par la sentinelle : une poussée au moins a réussi depuis le démarrage.
  { date -u +%FT%TZ > "$RUN/push-ok"; } 2>/dev/null || true
}

# ---- étapes ----------------------------------------------------------------
# Ordre imposé par la revue R11 : le minuteur et stop.sh avant tout réseau.

step_layout() {
  log "arborescence : $IN, $OUT, $RUN"
  mkdir -p "$IN" "$OUT/run" "$RUN" "$STATE"
  chmod 700 "$RUN"
  # W1-16 : le journal du bootstrap part dans $OUT, donc dans l'archive. Sans
  # lui, un PARTIAL n'emportait aucune cause de panne (le journal n'allait que
  # dans /var/log/cloud-init-output.log, jamais emballé). Aucune valeur de
  # secret n'est journalisée : les clés ne sont jamais affichées ni mises en
  # argv.
  if [ "${BOOTSTRAP_LOG:-1}" = "1" ]; then
    exec > >(tee -a "$OUT/bootstrap.log") 2>&1
    log "journal du bootstrap : $OUT/bootstrap.log"
  fi
  # Identifiant de passe, écrit une fois : il nomme les objets S3 de ce boot
  # (`snap/<role>-<run-id>`, `results/<role>/<run-id>.tar.zst`), donc deux
  # passes ne peuvent plus se recouvrir dans le même bucket (revue W1-06).
  RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-${VM_SLOT:-${VM_ROLE:-x}}}
  export RUN_ID VM_ROLE VM_SLOT VM_NEEDS_CORPUS_ZST VM_ENGINE_FILTER M_SNAP_SUBDIR
  # TMPDIR et XDG_RUNTIME_DIR dans /srv/bench/run : le scope systemd de
  # fair-ab.sh lit XDG_RUNTIME_DIR pour son verrou, et les dépaquetages
  # temporaires des scripts ne doivent pas atterrir dans le répertoire mondial.
  export TMPDIR=$RUN
  export XDG_RUNTIME_DIR=$RUN
  cat > "$RUN/bench.env" <<EOF
# Chemins de la VM (généré par bootstrap.sh, relu par run-*.sh, pack.sh et stop.sh)
BENCH_ROOT=$ROOT
BENCH_IN=$IN
BENCH_OUT=$OUT
BENCH_RUN=$RUN
VM_ROLE=${VM_ROLE:-}
VM_SLOT=${VM_SLOT:-}
VM_NEEDS_CORPUS_ZST=${VM_NEEDS_CORPUS_ZST:-1}
VM_ENGINE_FILTER=${VM_ENGINE_FILTER:-}
M_SNAP_SUBDIR=${M_SNAP_SUBDIR:-}
HOME=${HOME:-/root}
TMPDIR=$RUN
XDG_RUNTIME_DIR=$RUN
S3_ENDPOINT=$S3_ENDPOINT
S3_REGION=$S3_REGION
S3_PREFIX=$S3_PREFIX
# Le chemin du secret part dans bench.env : l'unité du minuteur ne reçoit QUE
# ce fichier (option -p EnvironmentFile=), et stop.sh doit retrouver les clés
# pour pousser. Avec le défaut en dur, un secret livré ailleurs qu'à
# /etc/bench/s3.env n'était jamais lu par la couche 3.
S3_ENV_FILE=$S3_ENV_FILE
RUN_MAX_S=$RUN_MAX_S
RUN_ID=$RUN_ID
EOF
  chmod 600 "$RUN/bench.env"
  # Le corpus décompressé (VM A, fair-ab.sh exige un fichier simple) va dans
  # $OUT/corpus : même volume que les sorties, jamais dans /tmp.
  mkdir -p "$OUT/corpus"
}

step_timer() {
  local seconds=$RUN_MAX_S deadline now
  if is_hi_role; then
    install -d -m 700 "$TRUSTED"
    now=$(date +%s)
    if [ ! -s "$TRUSTED/deadline" ]; then
      printf '%s\n' "$((now + RUN_MAX_S))" > "$TRUSTED/deadline"
    fi
    read -r deadline < "$TRUSTED/deadline"
    [[ "$deadline" =~ ^[0-9]+$ ]] || die "Invalid Run ${VM_ROLE^^} timer deadline"
    seconds=$((deadline - now))
    [ "$seconds" -gt 0 ] || fail_stop "Run ${VM_ROLE^^} timer expired"
  fi
  log "minuteur d'arrêt : $STOP_SCRIPT dans ${seconds}s (systemd-run --on-active)"
  write_stop_sh "$(dirname -- "$STOP_SCRIPT")"
  # Idempotence : une unité de même nom déjà armée est remplacée.
  systemctl stop bench-stop.timer bench-stop.service >/dev/null 2>&1 || true
  # `-p EnvironmentFile=` : une unité transitoire n'hérite pas de
  # l'environnement de l'appelant, et `stop.sh` a besoin du rôle, du préfixe et
  # de l'endpoint pour pousser sous la bonne clé (revue W1-03). `bash` en
  # premier argument : l'unité ne dépend pas du bit d'exécution, que S3 ne
  # conserve pas (revue W1-04).
  systemd-run --unit=bench-stop --on-active="$seconds" \
    -p "EnvironmentFile=$RUN/bench.env" --collect /bin/bash "$STOP_SCRIPT" \
    >/dev/null 2>&1 \
    || die "systemd-run indisponible : la couche 3 d'arrêt ne peut pas être armée"
  TIMER_ARMED=1
  log "minuteur armé : $(systemctl show -p ActiveEnterTimestamp --value bench-stop.timer 2>/dev/null || echo armé)"
}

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

write_stop_sh() {
  # stop.sh : couche 3 d'arrêt (§4). Elle coupe le runner, emballe ce qui
  # existe, pousse, écrit PARTIAL, puis éteint. Elle doit fonctionner même si
  # le runner est bloqué : d'où les délais courts et les `|| true`.
  local dir=${1:-$IN}
  mkdir -p "$dir"
  local generated
  generated=$(mktemp "$dir/.stop.XXXXXX")
  cat > "$generated" <<'STOP'
#!/usr/bin/env bash
# stop.sh — arrêt de sécurité armé par bootstrap.sh (couche 3 du plan §4).
# Coupé dans l'ordre : marqueur d'arrêt (le sampler s'arrête), runner tué,
# emballage de ce qui existe, poussée S3, PARTIAL.json, extinction.
# La raison vient de $RUN/stop-reason (écrit par bootstrap.sh) ou de REASON.
#
# Revue W1-03 : cette couche ne poussait RIEN. Trois causes, toutes corrigées
# ici : (1) une unité transitoire n'hérite pas de l'environnement de
# l'appelant, donc `VM_ROLE` valait `?` et `s5cmd` n'était pas dans `PATH` ;
# (2) le rôle `?` produisait une clé S3 invalide (`?` ouvre la chaîne de
# requête) ; (3) `pack.sh` n'était pas exécutable après un aller-retour S3.
# L'environnement vient maintenant de bench.env, `PATH` inclut l'outillage du
# bundle, `pack.sh` est appelé par `bash`, et rien n'est poussé sous une clé
# dont le rôle n'est pas a, b ou c.
set -uo pipefail
ROOT=${BENCH_ROOT:-/srv/bench}
IN=$ROOT/in
OUT=$ROOT/out
RUN=$ROOT/run
# shellcheck disable=SC1091
[ -s "$RUN/bench.env" ] && . "$RUN/bench.env"
# `pack.sh` est un processus enfant : les chemins qu'on lui passe doivent être
# EXPORTÉS, sinon il retombe sur ses propres défauts (`/srv/bench/…`) et
# emballe/allège un autre arbre que celui que stop.sh vient de décrire dès que
# `BENCH_ROOT` n'est pas le défaut. Même raison pour `VM_ROLE` et `RUN_ID`.
export BENCH_ROOT=$ROOT BENCH_IN=$IN BENCH_OUT=$OUT BENCH_RUN=$RUN
export VM_ROLE VM_SLOT=${VM_SLOT:-} RUN_ID=${RUN_ID:-}
ROLE=${VM_ROLE:-}
SLOT=${VM_SLOT:-$ROLE}
RESULT_SUB=${SLOT:-$ROLE}
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
S3_REGION=${S3_REGION:-fr-par}
S3_PREFIX=${S3_PREFIX:-campaign-v1}
S3_ENV_FILE=${S3_ENV_FILE:-/etc/bench/s3.env}
REASON=${REASON:-$(cat "$RUN/stop-reason" 2>/dev/null || echo "stop.sh timer")}
export HOME=${HOME:-/root}
export TMPDIR=$RUN
# `util-linux` (flock) et l'outillage du bundle : une unité systemd n'a que
# /usr/bin dans son PATH, et s5cmd n'y est pas.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
if [ "$ROLE" != h ] && [ "$ROLE" != i ] && [ "$ROLE" != j ]; then export PATH="$IN/toolchain/bin:$PATH"; fi
log() { printf '[stop %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

STOP
  declare -f guarded_poweroff >> "$generated"
  cat >> "$generated" <<'STOP'
# Appel de la sentinelle anti-silence de bootstrap.sh : rien n'a atteint S3 dans
# le délai, une poussée d'archive n'aboutirait pas non plus. On éteint donc sans
# emballer (les sorties restent sur le volume), sous la même preuve de VM louée.
# Pas de `sync` ici : sur un disque saturé il bloque dans le noyau, `timeout` ne
# peut pas le tuer, et la VM restait allumée. L'extinction synchronise elle-même.
if [ "${1:-}" = --silent-start ]; then
  guarded_poweroff "aucune poussée S3 réussie dans le délai de démarrage"
  exit 0
fi

# A failed admission must never publish a terminal marker under another
# attempt's prefix, even from the detached timer.
if [ -n "${VM_SLOT:-}" ]; then
  # The positive admission is outside the data disk. Lost on reboot or
  # revoked at a failed storage check, even after a successful S3 probe.
  if [[ ! -e $RUN/steps/s3env.done || -z $RUN_ID ]] ||
     ! read -r admitted device 2>/dev/null < /run/bench-slot-admitted ||
     [[ $admitted != "$RUN_ID" || ! $device =~ ^[0-9]+:[0-9]+$ ||
        $(findmnt -rn -M "$ROOT" -o MAJ:MIN) != "$device" ]]; then
    log "slot has no verified output destination"
    guarded_poweroff "slot has no verified output destination"
    exit 0
  fi
fi
mkdir -p "$RUN" "$OUT/run" 2>/dev/null || true

# 0. un seul stop.sh à la fois (revue W1-10) : le minuteur et le trap ERR de
#    bootstrap.sh pouvaient emballer, pousser et éteindre en parallèle.
if command -v flock >/dev/null 2>&1; then
  # Le groupe `{ …; }` borne la redirection : sur `exec`, un `2>/dev/null`
  # s'applique au SHELL ENTIER et durablement, donc tout le journal de stop.sh
  # (poussée, refus de rôle, décision d'extinction) partait à /dev/null. Seul
  # le descripteur 9 doit survivre.
  { exec 9>>"$RUN/stop.lock"; } 2>/dev/null || true
  flock -n 9 || { log "un autre stop.sh (ou le finalize du runner) tient $RUN/stop.lock : sortie sans rien faire"; exit 0; }
fi
# review-fix3 F4/F12 : le runner a déjà emballé ET poussé (sentinelle écrite par
# son finalize, sous ce même verrou). Un second PARTIAL réécrirait les mêmes
# clés du bucket : on n'emballe pas, on éteint seulement (les preuves sont
# parties). STOP_IGNORE_PUSHED=1 force l'emballage (diagnostic).
if [ -s "$RUN/pushed" ] && [ "${STOP_IGNORE_PUSHED:-0}" != "1" ]; then
  log "le runner a déjà poussé ses preuves ($(head -1 "$RUN/pushed" 2>/dev/null)) : pas de second emballage"
  sync
  guarded_poweroff "preuves déjà poussées par le runner"
  exit 0
fi
[ -s "$RUN/stop-reason" ] || printf '%s\n' "$REASON" > "$RUN/stop-reason" 2>/dev/null || true

# 1. marqueur d'arrêt lu par sampler.sh ($OUT/run/stop)
mkdir -p "$OUT/run" && : > "$OUT/run/stop"

# 2. runner : TERM, puis KILL après 60 s
if [ -s "$RUN/runner.pid" ]; then
  pid=$(cat "$RUN/runner.pid" 2>/dev/null || true)
  if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
    log "arrêt du runner pid=$pid"
    kill -TERM "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -KILL "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
  fi
fi

# 3. emballage + poussée. Le rôle décide de la clé S3 : sans rôle valide, on
#    refuse de pousser (une clé `results/?/…` ne se relit pas).
PACK_OK=0
case "$ROLE" in
  a|b|c|d|e|g|h|i|j) ;;
  *)
    log "REFUS : rôle '${ROLE:-<vide>}' (attendu a, b, c, d, e, g, h, i ou j) — rien n'est poussé sous une clé invalide"
    mkdir -p "$OUT/pack" 2>/dev/null || true
    printf 'rôle : %s\nraison : %s\nbench.env : %s\n' "${ROLE:-<vide>}" "$REASON" \
      "$([ -s "$RUN/bench.env" ] && echo présent || echo absent)" > "$OUT/pack/STOP-no-role.txt" 2>/dev/null || true
    log "les preuves restent dans $OUT (VM laissée allumée pour un opérateur)"
    exit 4
    ;;
esac
# W1-04 : les bits d'exécution ne survivent pas au bucket. On ne les suppose
# jamais : `bash <script>` partout.
if [ "$ROLE" != h ] && [ "$ROLE" != i ] && [ "$ROLE" != j ] && [ -s "$IN/scripts/pack.sh" ]; then
  chmod 755 "$IN"/scripts/*.sh 2>/dev/null || true
  if REASON="$REASON" timeout 900 bash "$IN/scripts/pack.sh" --role "$ROLE" ${VM_SLOT:+--slot "$VM_SLOT"} --partial --push --reason "$REASON"; then
    PACK_OK=1
  else
    log "pack.sh a échoué (voir $OUT/pack)"
  fi
else
  log "emballage intégré (tar des sorties, puis poussée curl)"
  mkdir -p "$OUT/pack"
  ARCH=$OUT/pack/results-$RESULT_SUB.tar.zst
  # Mêmes exclusions que pack.sh (revue W1-17) : sans elles, le repli
  # embarquait le corpus de 15 Go et les morceaux du feeder.
  if timeout 900 tar --zstd -cf "$ARCH" \
      --exclude='./pack' --exclude='./corpus' --exclude='./feeder-tmp' --exclude='./fair-ab/feeder-tmp' \
      -C "$OUT" . 2>/dev/null; then
    ( cd "$OUT/pack" && sha256sum "$(basename "$ARCH")" > "$(basename "$ARCH").sha256" ) 2>/dev/null || true
    SHA=$(awk '{print $1}' "$ARCH.sha256" 2>/dev/null || true)
    jq -nc --arg role "$ROLE" --arg slot "$RESULT_SUB" --arg at "$(date -u +%FT%TZ)" --arg reason "$REASON" \
      --arg host "$(hostname -s 2>/dev/null || echo vm)" --arg run_id "$RUN_ID" \
      --arg file "$(basename "$ARCH")" --arg sha "${SHA:-unknown}" \
      --argjson bytes "$(stat -c %s "$ARCH" 2>/dev/null || echo 0)" \
      '{marker:"PARTIAL", role:$role, slot:$slot, at:$at, host:$host, runId:$run_id, reason:$reason, fallback:true,
        archive:{file:$file, sha256:$sha, bytes:$bytes}}' > "$OUT/pack/PARTIAL.json" 2>/dev/null || true
    CURLRC=$RUN/curlrc
    if [ -s "$S3_ENV_FILE" ]; then
      # shellcheck disable=SC1091
      . "$S3_ENV_FILE"
      ( umask 077
        printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:%s:s3"\n' \
          "${BENCH_S3_ACCESS_KEY:-}" "${BENCH_S3_SECRET_KEY:-}" "$S3_REGION" > "$CURLRC" ) 2>/dev/null || true
      if [ -n "${BENCH_S3_BUCKET:-}" ] && [ -s "$CURLRC" ]; then
        base="${S3_ENDPOINT%/}/$BENCH_S3_BUCKET/$S3_PREFIX/results/$RESULT_SUB"
        ok=0
        for f in "$ARCH" "$ARCH.sha256" "$OUT/pack/PARTIAL.json"; do
          [ -s "$f" ] || continue
          timeout 600 curl -fsS --retry 3 --connect-timeout 30 --max-time 300 -K "$CURLRC" \
            -T "$f" "$base/$(basename "$f")" >/dev/null \
            && { log "poussé : $(basename "$f")"; ok=$((ok + 1)); } \
            || { log "poussée impossible : $(basename "$f") (clé ou bucket ?)"; break; }
        done
        [ "$ok" -eq 3 ] && PACK_OK=1
      else
        log "poussée du repli impossible : bucket ou secret S3 absent"
      fi
      rm -f "$CURLRC"
    else
      log "poussée du repli impossible : $S3_ENV_FILE absent"
    fi
  else
    log "tar du repli en échec"
  fi
fi

# 4. extinction. On n'éteint QUE si les preuves ont quitté le disque : une VM
#    éteinte sans poussée perd tout à la suppression k8s (revue W1-09). Sinon,
#    elle reste allumée pour qu'un opérateur la relève avant le minuteur k8s.
#    Sans preuve de VM louée, guarded_poweroff refuse et le journalise.
sync
if [ "$PACK_OK" = "1" ]; then
  guarded_poweroff "les preuves sont poussées ; couche 4 = suppression par k8s"
else
  log "PAS d'extinction : rien n'a été poussé, la VM reste allumée pour un opérateur"
fi
STOP
  chmod 700 "$generated"
  mv -Tf "$generated" "$dir/stop.sh"
}

cleanup_campaign_containers() {
  # Relance sur une VM réutilisée : un passage précédent a pu laisser des
  # conteneurs de campagne. On ne supprime que les noms explicites ci-dessous
  # (conventions de run-a.sh, run-b.sh, run-j.sh et compose.ext.yml) :
  # jamais de suppression globale, jamais un conteneur hors campagne.
  # Docker absent ou sans conteneur correspondant : on passe sans erreur.
  command -v docker >/dev/null 2>&1 || { log "conteneurs résiduels : docker absent, nettoyage sauté"; return 0; }
  local -a fixes=(bench-es bench-surch bench-surch-restored fairab-es fairab-surch fairab-restore)
  local -a prefixes=(bench-dataprep- engine-bench-ext-)
  local names name hit p
  names=$(docker ps -a --format '{{.Names}}' 2>/dev/null) \
    || { log "conteneurs résiduels : docker indisponible, nettoyage sauté"; return 0; }
  [ -n "$names" ] || return 0
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    hit=0
    for p in "${fixes[@]}"; do [ "$name" = "$p" ] && hit=1; done
    if [ "$hit" = 0 ]; then
      for p in "${prefixes[@]}"; do
        case "$name" in "$p"*) hit=1 ;; esac
      done
    fi
    [ "$hit" = 1 ] || continue
    if docker rm -f "$name" >/dev/null 2>&1; then
      log "conteneur résiduel supprimé : $name"
    else
      log "AVERTISSEMENT conteneur résiduel non supprimé : $name"
    fi
  done <<< "$names"
}

step_packages() {
  log "paquets : docker.io docker-compose-v2 jq zstd curl"
  export DEBIAN_FRONTEND=noninteractive
  # `needrestart` en mode liste : il ne redémarre pas docker au milieu d'une
  # mesure (revue W1-18).
  export NEEDRESTART_MODE=l
  local i
  # W1-18 : les unités de mise à jour automatique sont arrêtées AVANT apt, et
  # pas seulement leurs minuteurs. `apt-daily-upgrade.service` a un minuteur
  # `Persistent=true` : il peut démarrer au premier boot et mettre à jour
  # docker.io / containerd / runc pendant la campagne.
  systemctl stop apt-daily.service apt-daily-upgrade.service unattended-upgrades.service \
    apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
  systemctl mask apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
  # Et on attend que les verrous dpkg/apt soient libres au lieu de perdre trois
  # essais 10 s (un `apt-get update` d'arrière-plan peut tenir le verrou
  # plusieurs minutes au premier boot).
  local waited=0
  for i in $(seq 1 60); do
    if ! fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock >/dev/null 2>&1; then break; fi
    [ "$waited" -ge 600 ] && break
    sleep 10
    waited=$((waited + 10))
  done
  [ "$waited" -gt 0 ] && log "verrous apt attendus ${waited}s"
  # `-o DPkg::Lock::Timeout=600` reste en ceinture et bretelles.
  for i in 1 2 3; do
    timeout 300 apt-get -o DPkg::Lock::Timeout=600 update -qq && break
    [ "$i" = 3 ] && die "apt-get update a échoué trois fois"
    sleep 10
  done
  # bundle 17 : `docker-compose-v2` (même composant universe que docker.io).
  # Le docker.io d'Ubuntu 24.04 (29.1.3-0ubuntu3~24.04.2, celui de la VM B) ne
  # porte PAS `docker compose` (« unknown command », vérifié dans ubuntu:24.04) ;
  # or run-b.sh l'exige au préflight et `stack.sh ext-up` monte les piles
  # backend par compose. La première VM B est morte avant ce contrôle.
  timeout 900 apt-get -o DPkg::Lock::Timeout=600 install -y -qq --no-install-recommends \
    docker.io docker-compose-v2 jq zstd curl ca-certificates libxml-parser-perl \
    || die "apt-get install a échoué (verrou dpkg ou miroir)"
  # Aucune mise à jour ne doit redémarrer docker pendant une mesure : les
  # unités d'arrière-plan restent arrêtées et masquées, et docker/containerd
  # sont mis en attente explicitement (revue W1-18).
  apt-mark hold docker.io docker-compose-v2 containerd runc >/dev/null 2>&1 || true
  systemctl stop apt-daily.service apt-daily-upgrade.service unattended-upgrades.service >/dev/null 2>&1 || true
  log "mises à jour automatiques arrêtées et masquées, docker.io/containerd/runc en attente (held)"
  systemctl enable --now docker >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true
  command -v docker >/dev/null || die "docker absent après installation"
  command -v jq >/dev/null || die "jq absent après installation"
  command -v zstd >/dev/null || die "zstd absent après installation"
  command -v curl >/dev/null || die "curl absent après installation"
  # Échouer ici (minute 2) plutôt qu'au préflight du runner, après 3 Go de
  # téléchargement : sans plugin, la VM B ne monterait aucune pile backend.
  docker compose version >/dev/null 2>&1 || die "plugin docker compose absent après installation (docker-compose-v2)"
  log "docker compose : $(docker compose version --short 2>/dev/null || echo '?')"
  # Docker est prêt : une relance sur la même VM nettoie seule les
  # conteneurs de campagne laissés par le passage précédent.
  cleanup_campaign_containers
}

wait_s3env() {
  # Le secret est livré après le boot (revue R6) : on attend, on ne suppose
  # pas. 15 min par défaut, puis stop.sh avec la raison s3env-missing.
  local waited=0
  while [ ! -s "$S3_ENV_FILE" ]; do
    [ "$waited" -ge "$S3ENV_WAIT_S" ] && return 1
    log "attente de $S3_ENV_FILE : ${waited}s / ${S3ENV_WAIT_S}s"
    sleep "$S3ENV_POLL_S"
    waited=$((waited + S3ENV_POLL_S))
  done
  return 0
}

step_s3env() {
  log "secret S3 : $S3_ENV_FILE (mode 600, valeurs jamais affichées)"
  wait_s3env || fail_stop "s3env-missing"
  local mode
  mode=$(stat -c '%a' "$S3_ENV_FILE" 2>/dev/null || echo '?')
  [ "$mode" = "600" ] || log "AVERTISSEMENT mode $mode sur $S3_ENV_FILE (600 attendu)"
  write_curl_config
  log "bucket joignable : listage du préfixe $S3_PREFIX/"
  # Listage S3 (ListObjectsV2) signé par curl : à ce stade s5cmd n'existe pas
  # encore, c'est justement lui que l'étape suivante télécharge.
  timeout 120 curl -fsS -K "$CURL_CONFIG" -o "$RUN/.ls.xml" \
    "$(s3_url "?list-type=2&prefix=$S3_PREFIX&max-keys=1")" \
    || die "listage du préfixe $S3_PREFIX impossible (endpoint, clé ou bucket)"
  grep -q '<ListBucketResult' "$RUN/.ls.xml" || die "réponse de listage inattendue"
  rm -f "$RUN/.ls.xml"
  stale_bucket_preflight
}

stale_s5cmd() {
  # s5cmd de l'outillage, imprimé sur stdout seul (les journaux vont sur
  # stderr). À ce stade (étape s3env) l'étape toolchain n'a pas encore tourné :
  # si le binaire manque, on la lance maintenant — elle est idempotent, et le
  # passage normal la sautera ensuite (« outillage déjà présent »).
  local cand=${S5CMD_BIN:-}
  if [ -z "$cand" ]; then
    if is_hi_role; then cand=${TRUSTED:-}/toolchain/bin/s5cmd
    else cand=${IN:-}/toolchain/bin/s5cmd; fi
  fi
  if [ ! -x "$cand" ] && [ -z "${S5CMD_BIN:-}" ]; then
    log "archivage : s5cmd absent, téléchargement de l'outillage maintenant"
    step_toolchain >&2 || return 1
  fi
  [ -x "$cand" ] || return 1
  printf '%s\n' "$cand"
}

s3_list_strict() {
  # Listage intégral d'un préfixe (ListObjectsV2 paginé, jeton suivi jusqu'à
  # IsTruncated=false, sans borne de pages) : une ligne « taille<TAB>clé »
  # par objet sur stdout. Lecteur strict COMMUN au préflight hérité et à la
  # vérification d'archivage : chaque page doit être complète et cohérente
  # (KeyCount == nombre de Contents, taille numérique par objet,
  # IsTruncated/jeton cohérents, jeton jamais répété, page ≤ 8 Mio).
  # Tout écart → retour 1 sans sortie exploitable : une réponse coupée
  # échoue bruyamment, jamais conclue « vide ». Les journaux ne contiennent
  # que le préfixe, jamais les clés ni les jetons.
  local prefix=$1 token='' page body=$RUN/.ls-strict.xml
  local -A seen_tokens=()
  local -a lines=()
  while :; do
    local query="?list-type=2&prefix=$prefix&max-keys=1000"
    [[ -n $token ]] && query+="&continuation-token=$token"
    timeout 120 curl -fsS -K "$CURL_CONFIG" -o "$body" \
      "$(s3_url "$query")" \
      || { rm -f "$body"; log "listage strict de $prefix impossible (endpoint, clé ou bucket)"; return 1; }
    # Parse a complete page, including XML entities in opaque tokens. Any
    # invalid shape or count fails closed.
    page=$(perl -MXML::Parser - "$body" 2>/dev/null <<'PAGE'
    use strict;
    use warnings;
    use Encode qw(encode_utf8);
    my (@stack, @objs, %meta, $root, $text, $key, $size);
    die if -s $ARGV[0] > 8388608;
    XML::Parser->new(Handlers => {
      Doctype => sub { die }, ExternEnt => sub { die },
      Start => sub {
        my ($p, $tag) = @_;
        if (!@stack) { die unless $tag eq 'ListBucketResult'; $root = 1 }
        elsif ($tag =~ /^(KeyCount|IsTruncated|NextContinuationToken|Contents)$/) {
          die unless @stack == 1;
          if ($tag eq 'Contents') { undef $key; undef $size }
        } elsif ($tag eq 'Key') {
          die unless @stack == 2 && $stack[-1] eq 'Contents' && !defined $key;
        } elsif ($tag eq 'Size') {
          die unless @stack == 2 && $stack[-1] eq 'Contents' && !defined $size;
        }
        die if @stack && $stack[-1] =~ /^(Key|Size|IsTruncated|KeyCount|NextContinuationToken)$/;
        push @stack, $tag; $text = '';
      },
      Char => sub { $text .= $_[1] },
      End => sub {
        my $tag = pop @stack;
        if ($tag eq 'Key') { $key = $text }
        if ($tag eq 'Size') { $size = $text }
        if ($tag eq 'Contents') {
          die unless defined $key && length $key && $key !~ /[\x00-\x1f]/;
          die unless defined $size && $size =~ /^[0-9]+$/;
          push @objs, "$size\t$key";
        }
        if ($tag =~ /^(KeyCount|IsTruncated|NextContinuationToken)$/) {
          die if exists $meta{$tag};
          $meta{$tag} = $text;
        }
      },
    })->parsefile($ARGV[0]);
    die unless $root && defined $meta{KeyCount} && $meta{KeyCount} eq scalar @objs && @objs <= 1000;
    my $more = $meta{IsTruncated} // '';
    my $next = $meta{NextContinuationToken} // '';
    die unless ($more eq 'false' && !length $next) || ($more eq 'true' && length $next);
    # Encode the opaque token before crossing the line-oriented shell boundary.
    $next = encode_utf8($next);
    $next =~ s/([^A-Za-z0-9_.~-])/sprintf("%%%02X", ord($1))/ge;
    print "token=$next\n";
    print "$_\n" for @objs;
PAGE
    ) || { rm -f "$body"; log "listage strict de $prefix : page incomplète ou malformée (requires libxml-parser-perl)"; return 1; }
    rm -f "$body"
    lines=()
    mapfile -t lines <<< "$page"
    token=${lines[0]#token=}
    if (( ${#lines[@]} > 1 )); then printf '%s\n' "${lines[@]:1}"; fi
    [[ -n $token ]] || break
    # Use the encoded form in both the signed URL and the associative array.
    if [[ -n ${seen_tokens[$token]:-} ]]; then
      log "listage strict de $prefix : pagination invalide (jeton répété)"
      return 1
    fi
    seen_tokens[$token]=1
  done
  return 0
}

archive_stale_prefix() {
  # Archive l'ancien contenu de $S3_PREFIX/<sub>/ sous
  # $S3_PREFIX/results-stale/<RUN_ID>-prepass/<sub>/ (relecture croisée du
  # 27/12, règle swarm : un original n'est jamais supprimé avant que sa
  # copie ait été relue et que son empreinte — ici clé+taille — corresponde).
  # Copie serveur (s5cmd sync), puis listage intégral STRICT des deux côtés
  # et comparaison clé+taille : seuls les originaux présents des deux côtés
  # avec la même taille sont supprimés. Tout écart (clé absente de la copie,
  # taille différente, clé apparue après la copie donc non vérifiée) →
  # retour 1 SANS aucune suppression non vérifiée. Les signaux du passage
  # courant (`signals/<RUN_ID>/`) ne sont ni copiés ni supprimés. Le slot
  # m-build-w30 n'est jamais archivé : refus avant tout sync/suppression.
  # Retourne 1 sur tout échec : l'appelant s'arrête alors proprement
  # (fail-safe inchangé). Journal : noms de préfixes seulement, aucun secret.
  local sub=$1 s5cmd_bin dest_prefix src_list dst_list
  local key size rel dkey
  local -A dst_sizes=()
  local -a verified_keys=()
  dest_prefix="$S3_PREFIX/results-stale/$RUN_ID-prepass/$sub"
  if [ "${VM_SLOT:-}" = "m-build-w30" ] || [ "$sub" = "results/m-build-w30" ]; then
    log "archivage refusé : le slot m-build-w30 n'est jamais archivé ($S3_PREFIX/$sub/ toujours en place)"
    return 1
  fi
  s5cmd_bin=$(stale_s5cmd) \
    || { log "archivage en échec : s5cmd introuvable pour $S3_PREFIX/$sub/"; return 1; }
  load_s3_env
  log "archivage (copie serveur s5cmd sync) : $S3_PREFIX/$sub/ → $dest_prefix/"
  timeout 1800 "$s5cmd_bin" --endpoint-url "$S3_ENDPOINT" sync \
    --exclude "signals/$RUN_ID/*" --exclude "signals/$RUN_ID/**" \
    --exclude "*/signals/$RUN_ID/*" --exclude "*/signals/$RUN_ID/**" \
    --exclude "**/signals/$RUN_ID/*" --exclude "**/signals/$RUN_ID/**" \
    "s3://$BENCH_S3_BUCKET/$S3_PREFIX/$sub/*" "s3://$BENCH_S3_BUCKET/$dest_prefix/" \
    >/dev/null \
    || { log "archivage en échec : copie serveur impossible vers $dest_prefix/"; return 1; }
  src_list=$(s3_list_strict "$S3_PREFIX/$sub/") \
    || { log "archivage en échec : listage strict de la source $S3_PREFIX/$sub/ impossible — originaux conservés"; return 1; }
  dst_list=$(s3_list_strict "$dest_prefix/") \
    || { log "archivage en échec : listage strict de la destination $dest_prefix/ impossible — originaux conservés"; return 1; }
  while IFS=$'\t' read -r size key; do
    [ -n "$key" ] || continue
    dst_sizes["$key"]=$size
  done <<< "$dst_list"
  while IFS=$'\t' read -r size key; do
    [ -n "$key" ] || continue
    case "$key" in "$S3_PREFIX/$sub/signals/$RUN_ID/"*) continue ;; esac
    rel=${key#"$S3_PREFIX/$sub/"}
    dkey="$dest_prefix/$rel"
    if [[ -z ${dst_sizes[$dkey]+x} ]]; then
      log "archivage en échec : $key absent de la copie $dest_prefix/ — originaux conservés, aucune suppression"
      return 1
    fi
    if [[ ${dst_sizes[$dkey]} != "$size" ]]; then
      log "archivage en échec : taille différente pour $key (source $size, copie ${dst_sizes[$dkey]}) — originaux conservés, aucune suppression"
      return 1
    fi
    verified_keys+=("$key")
  done <<< "$src_list"
  log "copie vérifiée clé+taille vers $dest_prefix/ : suppression des seuls originaux vérifiés sous $S3_PREFIX/$sub/"
  local k
  for k in "${verified_keys[@]}"; do
    timeout 300 "$s5cmd_bin" --endpoint-url "$S3_ENDPOINT" rm \
      "s3://$BENCH_S3_BUCKET/$k" >/dev/null \
      || { log "archivage en échec : suppression d'un original vérifié impossible ($k)"; return 1; }
  done
  log "archivage vérifié par listage strict : originaux vérifiés supprimés sous $S3_PREFIX/$sub/, copie sous $dest_prefix/"
  return 0
}

stale_bucket_preflight() {
  # Revue W1-06. Une répétition (L1) écrivait dans le MÊME préfixe que la VM :
  # `results/a/DONE.json` d'une passe antérieure faisait conclure à collect.sh
  # que la collecte était finie, et k8s détruisait la VM en pleine mesure. De
  # même `snap/a` déjà peuplé faisait refuser le snapshot nommé `snap`.
  # Chaque passe porte maintenant son identifiant (`RUN_ID`, écrit par l'étape
  # `layout`) dans ses clés ; ici, si la place est déjà occupée, l'ancien
  # contenu est archivé sous `results-stale/<RUN_ID>-prepass/` puis le passage
  # continue — une relance nettoie seule son préfixe. Si l'archivage échoue
  # (erreur S3, ou préfixe non vide après suppression), on refuse de démarrer
  # comme avant. Les listages sont obligatoires et validés page par page ;
  # seuls les deux objets de sentinelle de cette passe (START.json et le
  # journal horodaté) sont admis comme signaux courants.
  local role=${VM_ROLE:-} slot=${VM_SLOT:-} res_sub snap_sub
  local -a subs=()
  case "$role" in
    a|b|c|d|e|g|h|i|j) ;;
    *) die "VM_ROLE invalide ('${role}') : les clés S3 en dépendent, rien ne démarre" ;;
  esac
  if [ -n "$slot" ]; then
    [[ "$slot" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "VM_SLOT invalide ('${slot}') : les clés S3 en dépendent"
    res_sub=$slot
    subs=("results/$res_sub")
    if [[ ${M_ROLE_MODE:-build} == build && -n ${M_SNAP_SUBDIR:-} ]]; then
      snap_sub=$M_SNAP_SUBDIR
      [[ $snap_sub =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "invalid snapshot directory"
      subs+=("snap/$snap_sub")
    fi
  else
    res_sub=$role
    subs=("results/$res_sub" "snap/$role")
  fi
  # All listings are mandatory and go through the common strict reader
  # (s3_list_strict). After a successful archive+deletion, the SAME prefix
  # is listed once more under the same admission rules: anything left that
  # is not admitted stops the run (stale-bucket-state) — the archive pass
  # must never skip this check, and « archivé » is only logged once the
  # re-listing confirms the prefix is clean.
  local sub
  for sub in "${subs[@]}"; do
    local archive_done=0 listed key size suffix own="$S3_PREFIX/$sub/signals/${RUN_ID:-}/"
    while :; do
      listed=$(s3_list_strict "$S3_PREFIX/$sub/") \
        || die "incomplete or malformed listing for $sub (strict listing failed)"
      local stale_found=0
      while IFS=$'\t' read -r size key; do
        [ -n "$key" ] || continue
        # Only the two exact objects written by this boot's sentinel are allowed.
        if [[ $sub == "results/$res_sub" && -n ${RUN_ID:-} && $key == "$own"* ]]; then
          suffix=${key#"$own"}
          if [[ $suffix == START.json || $suffix =~ ^journal/[0-9]{4}-[0-9]{8}T[0-9]{6}Z\.log$ ]]; then continue; fi
        fi
        stale_found=1; break
      done <<< "$listed"
      if [[ $stale_found == 0 ]]; then
        if [[ $archive_done == 1 ]]; then
          log "état hérité archivé : $S3_PREFIX/$sub/ vide au relisting strict, copie sous $S3_PREFIX/results-stale/$RUN_ID-prepass/$sub/"
        fi
        log "bucket propre : $S3_PREFIX/$sub/ vide"
        break
      fi
      log "état hérité : $S3_PREFIX/$sub/ n'est pas vide"
      # --check-output est en lecture seule (NO_STOP, RUN_ID vide) : aucun
      # archivage, refus sec comme avant. Idem au second passage : un reste
      # non admis après archivage arrête le passage. Sur une vraie passe,
      # l'ancien contenu est archivé sous results-stale/<RUN_ID>-prepass/
      # (copie serveur, signaux du passage courant exclus, vérification
      # clé+taille des deux côtés avant toute suppression) puis le MÊME
      # préfixe est relisté strictement une fois ; échec → arrêt propre.
      # Le slot m-build-w30 n'est jamais archivé : refus explicite avant
      # tout sync/suppression (ses résultats ne bougent jamais sur relance).
      if [[ ${NO_STOP:-0} == 1 || -z ${RUN_ID:-} || $archive_done == 1 ]]; then
        fail_stop "stale-bucket-state: $S3_PREFIX/$sub/ n'est pas vide (passe antérieure ; RUN_ID=$RUN_ID)"
      fi
      if [[ ${VM_SLOT:-} == m-build-w30 ]]; then
        fail_stop "stale-bucket-state: $S3_PREFIX/$sub/ n'est pas vide et slot m-build-w30 jamais archivé (refus explicite ; RUN_ID=$RUN_ID)"
      fi
      log "archivage de l'état hérité vers $S3_PREFIX/results-stale/$RUN_ID-prepass/$sub/ avant de continuer"
      if ! archive_stale_prefix "$sub"; then
        fail_stop "stale-bucket-state: $S3_PREFIX/$sub/ n'est pas vide et archivage en échec (passe antérieure ; RUN_ID=$RUN_ID)"
      fi
      archive_done=1
    done
  done
}

h_toolchain() {
  local payload=$TRUSTED/toolchain.tar.zst stage
  [[ "$TOOLCHAIN_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "Run H toolchain pin missing"
  install -d -m 700 "$TRUSTED"
  if [ ! -f "$payload" ]; then
    s3_get "$TOOLCHAIN_KEY" "$payload" 1800 || die "Run H toolchain download failed"
  fi
  [ ! -L "$payload" ] && [ "$(sha256sum "$payload" | cut -d' ' -f1)" = "$TOOLCHAIN_SHA256" ] \
    || die "Run H toolchain hash mismatch"
  stage=$(mktemp -d "$TRUSTED/.toolchain.XXXXXX")
  timeout 600 tar --zstd -xf "$payload" -C "$stage" || die "Run H toolchain extraction failed"
  rm -rf -- "$TRUSTED/toolchain"
  mv -T "$stage" "$TRUSTED/toolchain"
}

step_toolchain() {
  local tc=$IN/toolchain
  log "outillage : téléchargement de s3://…/$TOOLCHAIN_KEY (revue R4 : plus de user-data)"
  # Variante « reprise » : l'outillage déjà dépaqueté et fonctionnel suffit.
  if is_hi_role; then
    h_toolchain
    tc=$TRUSTED/toolchain
  elif [ -x "$tc/node/bin/node" ] && [ -x "$tc/bin/s5cmd" ] && [ -e "$tc/tsx/node_modules/tsx/dist/cli.mjs" ]; then
    log "outillage déjà présent, téléchargement sauté"
  else
    s3_get "$TOOLCHAIN_KEY" "$PAYLOAD" 1800 || die "téléchargement de $TOOLCHAIN_KEY impossible"
    if [ -n "$TOOLCHAIN_SHA256" ]; then
      local got
      got=$(sha256sum "$PAYLOAD" | cut -d' ' -f1)
      [ "$got" = "$TOOLCHAIN_SHA256" ] \
        || die "empreinte de l'outillage différente : attendu $TOOLCHAIN_SHA256, calculé $got"
      log "empreinte de l'outillage vérifiée (user-data)"
    elif [ "$ALLOW_UNPINNED" = "1" ]; then
      log "AVERTISSEMENT TOOLCHAIN_SHA256 absent (ALLOW_UNPINNED=1) : empreinte non vérifiée"
    else
      die "TOOLCHAIN_SHA256 absent du user-data : outillage non vérifiable"
    fi
    mkdir -p "$tc"
    timeout 600 tar --zstd -xf "$PAYLOAD" -C "$tc" || die "dépaquetage de l'outillage en échec"
    rm -f "$PAYLOAD"
  fi
  # Un seul répertoire dans PATH : $IN/toolchain/bin (wrappers node, tsx, s5cmd).
  export PATH="$tc/bin:$PATH"
  [ -x "$tc/node/bin/node" ] || die "node absent de l'outillage"
  [ -x "$tc/bin/tsx" ] || die "tsx absent de l'outillage"
  [ -x "$tc/bin/s5cmd" ] || die "s5cmd absent de l'outillage"
  "$tc/node/bin/node" --version
  "$tc/bin/tsx" --version >/dev/null || die "tsx ne démarre pas"
  "$tc/bin/s5cmd" version | head -2
}

h_manifest() {
  local manifest=$1 role_field=runH
  if [ "$VM_ROLE" = i ]; then role_field=runI
  elif [ "$VM_ROLE" = j ]; then role_field=runJ
  fi
  [[ "$MANIFEST_SHA256" =~ ^[0-9a-f]{64}$ ]] && [ -f "$manifest" ] && [ ! -L "$manifest" ] \
    && [ "$(sha256sum "$manifest" | cut -d' ' -f1)" = "$MANIFEST_SHA256" ] \
    || die "Run ${VM_ROLE^^} manifest hash mismatch"
  jq -e --arg payload "$TOOLCHAIN_SHA256" --arg rf "$role_field" --arg role "$VM_ROLE" '
    def input:
      (.path | type == "string" and test("^[A-Za-z0-9_@./-]+$") and
        (split("/") | all(length > 0 and . != "." and . != ".."))) and
      (.bytes | type == "number" and . >= 0 and floor == .) and
      (.sha256 | type == "string" and test("^[0-9a-f]{64}$"));
    .[$rf].draft == false and .[$rf].missing == [] and
    .payload.sha256 == $payload and (.corpus | input and .path == "corpus/deces-28M.ndjson.zst") and
    (.files | length > 0 and all(input) and (map(.path) | length == (unique | length))) and
    (.[$rf].overlay_inputs | type == "array") and
    ([.images[] | select(.roles | index($role))] | length > 0 and all(.missing != true))
  ' "$manifest" >/dev/null || die "Invalid Run ${VM_ROLE^^} manifest"
}

h_verify_inputs() {
  local tree=$1 verifier
  h_manifest "$tree/manifest.json"
  verifier=$(mktemp "$TRUSTED/.verify.XXXXXX.mjs")
  # This function is embedded by the user-data generator. It never reads
  # executable code from the input tree.
  write_h_verifier > "$verifier" || die "Embedded verifier unavailable"
  local -a mv_flags=(--strict-tree --require-images="$VM_ROLE")
  if [ "${VM_NEEDS_CORPUS_ZST:-1}" != "1" ]; then mv_flags+=(--no-corpus); fi
  timeout 3600 "$TRUSTED/toolchain/node/bin/node" "$verifier" "$tree" "$tree/manifest.json" \
    "${mv_flags[@]}" --json "$OUT/manifest-check.json" > "$OUT/manifest-check.txt" \
    || die "Run ${VM_ROLE^^} input verification failed"
  rm -f -- "$verifier"
  chmod 755 "$tree"/scripts/*.sh "$tree"/surch/deploy/bench-local/*.sh "$tree"/oracle/*
  if [ -d "$tree/private/realq" ]; then
    chmod 700 "$tree/private" "$tree/private/realq"
    chmod 600 "$tree/private/realq/"*.ndjson
  fi
}

h_inputs() {
  if [ "$FORCE" != 1 ] && [ -e "$STATE/inputs.done" ]; then
    h_verify_inputs "$IN"
    return
  fi
  local stage commands prefix path role_field=runH
  if [ "$VM_ROLE" = i ]; then role_field=runI
  elif [ "$VM_ROLE" = j ]; then role_field=runJ
  fi
  stage=$(mktemp -d "$RUN/.inputs.XXXXXX")
  commands=$(mktemp "$TRUSTED/.downloads.XXXXXX")
  s3_get "$S3_PREFIX/manifest.json" "$stage/manifest.json" 300 || die "Run ${VM_ROLE^^} manifest download failed"
  h_manifest "$stage/manifest.json"
  load_s3_env
  jq -er --arg base "$S3_BASE_PREFIX" --arg overlay "$S3_PREFIX" --arg rf "$role_field" '
    .[$rf].overlay_inputs as $delta | .files[].path as $path |
    [(if $delta | index($path) then $overlay else $base end), $path] | @tsv
  ' "$stage/manifest.json" > "$commands"
  (
    umask 077
    while IFS=$'\t' read -r prefix path; do
      mkdir -p -- "$stage/$(dirname -- "$path")"
      printf 'cp "s3://%s/%s/inputs/%s" "%s/%s"\n' "$BENCH_S3_BUCKET" "$prefix" "$path" "$stage" "$path"
    done < "$commands"
  ) > "$commands.batch"
  # s5cmd accepts exact source keys via run; the downloaded manifest was
  # already authenticated and each resulting file is verified below.
  (
    umask 077
    timeout 3600 "$TRUSTED/toolchain/bin/s5cmd" --endpoint-url "$S3_ENDPOINT" run "$commands.batch" >/dev/null
  ) || die "Run H input download failed"
  rm -f -- "$commands" "$commands.batch"
  if [ "${VM_NEEDS_CORPUS_ZST:-1}" = "1" ]; then
    mkdir -p "$stage/corpus"
    s3_get "$CORPUS_KEY" "$stage/corpus/deces-28M.ndjson.zst" 3600 || die "Run H corpus download failed"
  else
    log "corpus : sauté (VM_NEEDS_CORPUS_ZST=${VM_NEEDS_CORPUS_ZST:-0}, restauration par snapshot)"
  fi
  h_verify_inputs "$stage"
  rm -rf -- "$IN"
  mv -T -- "$stage" "$IN"
  heartbeat BOOT
  rm -f "$CURL_CONFIG"
  curl_config_ready=0
}

step_inputs() {
  if is_hi_role; then h_inputs; return; fi
  log "entrées : téléchargement de s3://$BENCH_S3_BUCKET/$S3_PREFIX/ vers $IN"
  load_s3_env
  # 1. le manifeste d'abord : il donne la liste et les empreintes attendues
  timeout 300 "$IN/toolchain/bin/s5cmd" --endpoint-url "$S3_ENDPOINT" \
    cp "s3://$BENCH_S3_BUCKET/$S3_PREFIX/manifest.json" "$IN/manifest.json" >/dev/null
  [ -s "$IN/manifest.json" ] || die "manifest.json vide après téléchargement"
  if [ -n "$MANIFEST_SHA256" ]; then
    local got
    got=$(sha256sum "$IN/manifest.json" | cut -d' ' -f1)
    [ "$got" = "$MANIFEST_SHA256" ] \
      || die "empreinte du manifeste différente : attendu $MANIFEST_SHA256, calculé $got"
    log "empreinte du manifeste vérifiée (user-data)"
  elif [ "$ALLOW_UNPINNED" = "1" ]; then
    log "AVERTISSEMENT MANIFEST_SHA256 absent (ALLOW_UNPINNED=1)"
  else
    die "MANIFEST_SHA256 absent du user-data : manifeste non vérifiable"
  fi
  # 2. inputs/ (scripts, fixtures, images, oracle)
  # Pas de `--recursive` : s5cmd n'a pas ce drapeau (`Incorrect Usage: flag
  # provided but not defined: -recursive`) et un joker de source est déjà
  # récursif (revue W1-01). Cette ligne échouait donc à chaque démarrage.
  # run C : la base d'abord (objets repris), puis le préfixe de la VM PAR-DESSUS
  # (s5cmd cp écrase) : un fichier changé arrive dans sa version nouvelle. Ce que
  # la base porte en plus (archive surch précédente) n'est ni chargé (le
  # manifeste nomme les images) ni compté (manifest-verify lit le manifeste).
  if [ "$VM_ROLE" = g ] || [ "$VM_ROLE" = h ]; then
    install -d -m 700 "$IN/private" "$IN/private/realq"
  fi
  if [ -n "$S3_BASE_PREFIX" ] && [ "$S3_BASE_PREFIX" != "$S3_PREFIX" ]; then
    log "entrées reprises : s3://$BENCH_S3_BUCKET/$S3_BASE_PREFIX/inputs/ (base), puis $S3_PREFIX/inputs/ par-dessus"
    timeout 3600 "$IN/toolchain/bin/s5cmd" --endpoint-url "$S3_ENDPOINT" \
      cp "s3://$BENCH_S3_BUCKET/$S3_BASE_PREFIX/inputs/*" "$IN/" >/dev/null
  fi
  ( umask 077
    timeout 3600 "$IN/toolchain/bin/s5cmd" --endpoint-url "$S3_ENDPOINT" \
      cp "s3://$BENCH_S3_BUCKET/$S3_PREFIX/inputs/*" "$IN/" >/dev/null
  )
  if [ "$VM_ROLE" = g ] || [ "$VM_ROLE" = h ]; then
    chmod 600 "$IN/private/realq/g-bodies.ndjson"
  fi
  if [ "$VM_ROLE" = h ]; then
    chmod 600 "$IN/private/realq/h-extra-bodies.ndjson"
  fi
  # 3. corpus, seulement si la VM en a besoin (VM B lit le .zst, VM A le décompresse)
  if [ "${VM_NEEDS_CORPUS_ZST:-1}" = "1" ] && [ ! -s "$IN/corpus/deces-28M.ndjson.zst" ]; then
    log "corpus : s3://$BENCH_S3_BUCKET/$CORPUS_KEY"
    timeout 3600 "$IN/toolchain/bin/s5cmd" --endpoint-url "$S3_ENDPOINT" \
      cp "s3://$BENCH_S3_BUCKET/$CORPUS_KEY" "$IN/corpus/deces-28M.ndjson.zst" >/dev/null
  fi
  # 4. empreintes : chaque fichier du manifeste, sans exception
  log "vérification sha256 contre $IN/manifest.json"
  # Le corpus n'est pas demandé par tous les rôles : vérifier son empreinte
  # quand il n'a pas été téléchargé fait échouer l'étape `inputs` pour un
  # fichier volontairement absent. On garde la vérification stricte quand il
  # EST demandé (un téléchargement raté doit alors arrêter la VM).
  local -a mv_flags=(--require-images="$VM_ROLE")
  case "${VM_NEEDS_CORPUS_ZST:-1}" in
    1) ;;
    *) mv_flags+=(--no-corpus) ;;
  esac
  PATH="$IN/toolchain/bin:$PATH" timeout 3600 "$IN/toolchain/node/bin/node" \
    "$IN/scripts/manifest-verify.mjs" "$IN" "$IN/manifest.json" \
    "${mv_flags[@]}" --json "$OUT/manifest-check.json" \
    | tee "$OUT/manifest-check.txt"
  [ "${PIPESTATUS[0]}" -eq 0 ] || die "manifest-verify : écart d'empreinte (voir $OUT/manifest-check.txt)"
  # 4bis. bits d'exécution (revue W1-04). S3 ne conserve aucun mode POSIX : les
  # scripts arrivent en 644 et `run-a.sh` échouait en 126 sur `sampler.sh`,
  # `fair-ab.sh` et `pack.sh` (échec silencieux pour le sampler, lancé en
  # arrière-plan). On repose 755 après la vérification d'empreintes, sur les
  # seuls fichiers que la campagne exécute directement.
  chmod 755 "$IN"/scripts/*.sh "$IN"/surch/deploy/bench-local/*.sh "$IN"/oracle/* 2>/dev/null || true
  [ -x "$IN/scripts/pack.sh" ] || die "pack.sh non exécutable après chmod"
  [ -x "$IN/surch/deploy/bench-local/fair-ab.sh" ] || die "fair-ab.sh non exécutable après chmod"
  log "bits d'exécution reposés (scripts/, surch/deploy/bench-local/, oracle/)"
  # 5. battement de cœur (revue R10) : la collecte distingue « démarre encore »
  #    de « morte » sans attendre le marqueur final.
  heartbeat BOOT
  # W1-24 : le fichier de configuration curl porte les deux clés. Il n'a plus
  # d'usage après la poussée du battement : on le supprime (il sera réécrit à
  # la demande par write_curl_config).
  rm -f "$CURL_CONFIG"
  curl_config_ready=0
  log "curlrc supprimé après usage (les clés ne restent pas sur le disque)"
}

heartbeat() {
  local marker=$1 file=$RUN/$1.json sub
  sub=$(slot_or_role)
  jq -n --arg marker "$marker" --arg role "${VM_ROLE:-?}" --arg slot "$sub" --arg at "$(date -u +%FT%TZ)" \
    --arg host "$(hostname -s 2>/dev/null || echo vm)" \
    --arg manifest "$(sha256sum "$IN/manifest.json" 2>/dev/null | cut -d' ' -f1 || echo unknown)" \
    --arg phase "$(cat "$OUT/phase" 2>/dev/null || echo boot)" \
    '{marker:$marker, role:$role, slot:$slot, at:$at, host:$host, manifest_sha256:$manifest, phase:$phase}' \
    > "$file" 2>/dev/null || return 0
  s3_put "$file" "$S3_PREFIX/results/$sub/$marker.json" \
    && log "battement $marker poussé dans results/$sub/" \
    || log "AVERTISSEMENT battement $marker non poussé"
}

# ---- battement périodique (heartbeat.json) ---------------------------------
# BOOT.json n'est poussé qu'une fois : après lui, une VM bloquée et une VM qui
# travaille se ressemblaient. Une boucle d'arrière-plan pousse l'heure, l'étape
# et le nombre de documents. Best-effort : rien ici ne peut arrêter la VM.
HEARTBEAT_S=${HEARTBEAT_S:-60}
HEARTBEAT_PID=
HEARTBEAT_CURLRC=$RUN/.heartbeat.curlrc

docs_loaded() {
  # Dernier `_count` que le runner a journalisé (relevé d'ingestion de run-j.sh
  # ou compte final de run-b.sh) ; `null` tant qu'aucun n'est lisible.
  local n
  n=$(grep -oE '"count":[0-9]+|_count [a-z]+ \([^)]*\) : [0-9]+' "$OUT/bootstrap.log" 2>/dev/null \
    | tail -n 1 | grep -oE '[0-9]+$') || n=
  printf '%s\n' "${n:-null}"
}

heartbeat_tick() {
  # Pas de poussée avant la fin de l'étape s3env : le secret n'est pas là, et
  # stale_bucket_preflight refuserait results/<slot>/ à cause de notre propre
  # objet (arrêt « stale-bucket-state » d'une VM saine).
  [ -e "$STATE/s3env.done" ] || return 0
  local file=$RUN/heartbeat.json sub
  sub=$(slot_or_role)
  jq -n --arg role "${VM_ROLE:-?}" --arg slot "$sub" --arg at "$(date -u +%FT%TZ)" \
    --arg run_id "$(sed -n 's/^RUN_ID=//p' "$RUN/bench.env" 2>/dev/null)" \
    --arg step "$(cat "$RUN/current-step" 2>/dev/null || echo boot)" \
    --arg phase "$(cat "$OUT/phase" 2>/dev/null || true)" \
    --argjson docs "$(docs_loaded)" \
    '{marker:"HEARTBEAT", role:$role, slot:$slot, run_id:$run_id, at:$at, step:$step,
      phase:(if $phase == "" then null else $phase end), docs_loaded:$docs}' > "$file" || return 0
  s3_put "$file" "$S3_PREFIX/results/$sub/heartbeat.json" 20
}

heartbeat_loop() {
  # Sous-shell isolé : pas de trap ERR, pas de verrou hérité (fd 8), aucune
  # sortie, et `die`/`fail_stop` (appelés par load_s3_env) ne quittent que le
  # battement en cours au lieu de lancer stop.sh. Fichier curl distinct :
  # l'étape inputs supprime le sien (W1-24) pendant que la boucle tourne.
  trap - ERR EXIT
  set +e
  exec 8>&- >/dev/null 2>&1
  die() { exit 1; }
  fail_stop() { exit 1; }
  CURL_CONFIG=$HEARTBEAT_CURLRC
  while kill -0 "$$" 2>/dev/null; do
    ( trap 'rm -f "$HEARTBEAT_CURLRC"' EXIT; heartbeat_tick )
    sleep "$HEARTBEAT_S"
  done
}

heartbeat_stop() {
  # `|| true` : une boucle déjà morte ne doit pas déclencher le trap ERR (stop.sh).
  if [ -n "$HEARTBEAT_PID" ]; then kill "$HEARTBEAT_PID" 2>/dev/null || true; fi
  rm -f "$HEARTBEAT_CURLRC"
}

# ---- sentinelle anti-silence ------------------------------------------------
# Essai du 23/12/2026 : une VM payée jusqu'à son expiration sans qu'un seul objet
# n'atteigne S3. Une boucle d'arrière-plan, lancée avant la première étape :
#   1. pousse `signals/<run-id>/START.json` dès que le secret S3 est lisible ;
#   2. pousse les lignes nouvelles du journal toutes les 30 s
#      (`signals/<run-id>/journal/NNNN-<heure>.log`, à recoller dans l'ordre) ;
#   3. éteint la VM si AUCUNE poussée n'a réussi 300 s après le départ du script.
# Elle ne voit pas une VM créée sans user-data : ce script n'y tourne pas.
# Elle survit au bootstrap tant que rien n'est parti : une étape ratée avec S3
# muet laissait la VM allumée (stop.sh n'éteint pas sans poussée réussie).
rehearsal_only() { # <valeur demandée> <défaut> : surcharge admise en conteneur seulement
  if [[ "$1" =~ ^[1-9][0-9]*$ ]] && { [ -e /.dockerenv ] || [ -e /run/.containerenv ]; }; then
    printf '%s\n' "$1"
  else
    printf '%s\n' "$2"
  fi
}
SENTINEL_STOP_S=$(rehearsal_only "${SENTINEL_STOP_S:-}" 300)
SENTINEL_JOURNAL_S=$(rehearsal_only "${SENTINEL_JOURNAL_S:-}" 30)
SENTINEL_PART_MAX=1048576
SENTINEL_CURLRC=$RUN/.sentinel.curlrc
SENTINEL_OFF=0
SENTINEL_N=0

sentinel_elapsed() { # secondes depuis le départ du script, dans EL
  local up
  read -r up _ < /proc/uptime
  EL=$(( ${up%%.*} - BOOT_T0 ))
}

sentinel_put() ( # <fichier> <nom sous signals/<run-id>/> <délai curl en s>
  CURL_CONFIG=$SENTINEL_CURLRC
  curl_config_ready=0
  trap 'rm -f "$SENTINEL_CURLRC"' EXIT
  [ -s "$S3_ENV_FILE" ] || exit 1
  load_s3_env
  # pack.sh cherche les clés avant d'archiver ; ce chemin-ci ne passe pas par lui.
  body=$(tr -d '\0' < "$1")
  if [[ "$body" == *"$BENCH_S3_ACCESS_KEY"* || "$body" == *"$BENCH_S3_SECRET_KEY"* ]] \
     || grep -qE '(ACCESS_KEY|SECRET_KEY|ACCESS_KEY_ID)=[A-Za-z0-9+/]{8,}|BEGIN [A-Z ]*PRIVATE KEY' "$1"; then
    printf '[sentinelle] morceau retenu : motif de secret\n' > "$1"
  fi
  s3_put "$1" "$S3_PREFIX/results/$(slot_or_role)/signals/$RUN_ID/$2" "$3"
)

sentinel_start_signal() { # <tentative> <délai curl>. Sans jq : les paquets ne sont pas là.
  local file=$RUN/signals/START.json
  printf '{"marker":"SIGNAL","role":"%s","slot":"%s","run_id":"%s","phase":"%s","host":"%s","script_started_at":"%s","at":"%s","elapsed_s":%d,"attempt":%d}\n' \
    "${VM_ROLE:-?}" "$(slot_or_role)" "$RUN_ID" "$(cat "$RUN/current-step" 2>/dev/null || echo boot)" \
    "$( (hostname -s 2>/dev/null || echo vm) | tr -cd 'A-Za-z0-9._-')" "$BOOT_T0_UTC" "$(date -u +%FT%TZ)" "$EL" "$1" > "$file"
  sentinel_put "$file" START.json "$2"
}

sentinel_journal() { # <délai curl> : un morceau, en lignes entières ; repris si la poussée échoue
  local src=$OUT/bootstrap.log raw=$RUN/signals/raw part=$RUN/signals/part.log bytes
  tail -c "+$((SENTINEL_OFF + 1))" "$src" 2>/dev/null | head -c "$SENTINEL_PART_MAX" > "$raw"
  if [ -n "$(tail -c 1 "$raw" | tr '\0' x)" ]; then LC_ALL=C sed '$d' "$raw" > "$part"; else cp -f "$raw" "$part"; fi
  if [ ! -s "$part" ] && [ "$(stat -c %s "$raw")" -ge "$SENTINEL_PART_MAX" ]; then cp -f "$raw" "$part"; fi
  bytes=$(stat -c %s "$part")
  if [ "$bytes" -eq 0 ]; then
    printf '[sentinelle %s] aucune nouvelle ligne (octet %s)\n' "$(date -u +%H:%M:%S)" "$SENTINEL_OFF" > "$part"
  fi
  sentinel_put "$part" "$(printf 'journal/%04d-%s.log' "$SENTINEL_N" "$(date -u +%Y%m%dT%H%M%SZ)")" "$1" || return 1
  SENTINEL_OFF=$((SENTINEL_OFF + bytes))
  SENTINEL_N=$((SENTINEL_N + 1))
}

sentinel_loop() {
  # Sous-shell isolé, comme heartbeat_loop : ni trap ERR, ni verrou (fd 8), et
  # `die` ne quitte que la tentative en cours.
  trap - ERR EXIT
  set +e
  exec 8>&- >> "$OUT/bootstrap.log" 2>&1
  die() { exit 1; }
  fail_stop() { exit 1; }
  local sent=0 tries=0 wait=1 next_try=0 next_journal=0 max alive
  while :; do
    alive=1; kill -0 "$$" 2>/dev/null || alive=0
    sentinel_elapsed
    if [ ! -e "$RUN/push-ok" ] && [ "$EL" -ge "$SENTINEL_STOP_S" ]; then
      date -u +%FT%TZ > "$RUN/silent-start"
      log "SILENCE : aucune poussée S3 réussie en ${EL}s (borne ${SENTINEL_STOP_S}s, secret $([ -s "$S3_ENV_FILE" ] && echo présent || echo absent), $tries tentatives) : arrêt gardé"
      sentinel_journal 5
      if [ "$NO_STOP" = 1 ]; then log "arrêt non demandé (NO_STOP)"; return; fi
      BENCH_ROOT="$ROOT" VM_ROLE="$VM_ROLE" bash "$RUN/signals/stop.sh" --silent-start
      return
    fi
    if [ "$sent" = 0 ] && [ "$EL" -ge "$next_try" ] && [ -s "$S3_ENV_FILE" ]; then
      tries=$((tries + 1))
      # s3_put dure au plus deux fois ce délai : la borne n'est pas repoussée.
      max=5
      if [ ! -e "$RUN/push-ok" ] && [ "$(((SENTINEL_STOP_S - EL) / 2))" -lt 5 ]; then max=$(((SENTINEL_STOP_S - EL + 1) / 2)); fi
      if sentinel_start_signal "$tries" "$max"; then
        sent=1
        log "signal de démarrage poussé à ${EL}s (tentative $tries)"
      else
        sentinel_elapsed
        next_try=$((EL + wait))
        if [ "$wait" -lt 8 ]; then wait=$((wait * 2)); fi
      fi
    fi
    if [ -e "$RUN/push-ok" ]; then
      if [ "$alive" = 0 ] || [ "$EL" -ge "$RUN_MAX_S" ]; then sentinel_journal 20; return; fi
      if [ "$EL" -ge "$next_journal" ]; then
        sentinel_journal 10
        next_journal=$((EL + SENTINEL_JOURNAL_S))
      fi
      sleep 2
    else
      sleep 1
    fi
  done
}

sentinel_arm() {
  # RUN_ID nomme les clés dès maintenant ; step_layout le reprend tel quel. Au
  # second passage (layout sautée), c'est celui du premier.
  if [ -z "${RUN_ID:-}" ] && step_can_skip layout; then
    RUN_ID=$(sed -n 's/^RUN_ID=//p' "$RUN/bench.env" 2>/dev/null | tail -n 1) || true
  fi
  RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-${VM_SLOT:-${VM_ROLE:-x}}}
  rm -f "$RUN/push-ok" "$RUN/silent-start"
  write_stop_sh "$RUN/signals"
  sentinel_loop &
  SENTINEL_PID=$!
}

image_matches_filter() {
  # Returns 0 if jq filter selects the image for VM_ENGINE_FILTER.
  local filter=${VM_ENGINE_FILTER:-}
  [ -z "$filter" ] || [ "$filter" = all ]
}

image_filter_jq() {
  cat <<'JQ'
  def matches_engine($filter; $surch_tag; $base_tag; $es_tag):
    if ($filter == "" or $filter == "all") then true
    else
      ($filter | split(",") | map(gsub("^\\s+|\\s+$"; ""))) as $fs |
      .tag as $t |
      any($fs[]; . as $f |
        if $f == "all" then true
        elif $f == "es" then ($t == $es_tag or ($t | test("(^|/)es:|elasticsearch")))
        elif $f == "surch-candidate" or $f == "candidate" then ($t == $surch_tag or $t == "alpine:3")
        elif $f == "surch-baseline" or $f == "baseline" then ($t == $base_tag or $t == "alpine:3")
        elif $f == "dataprep" then ($t | test("matchid-backend"))
        elif $f == "alpine" then ($t == "alpine:3")
        else ($t == $f)
        end)
    end;
JQ
}

# Source UNIQUE de la sélection : step_images la charge, et bundle.sh la rejoue
# par slot (--image-select) avant de publier un bundle.
# image_select <manifeste> : « étiquette<TAB>fichier », une ligne par image.
image_select() {
  jq -r --arg role "${VM_ROLE:-?}" --arg slot "${VM_SLOT:-}" --arg filter "${VM_ENGINE_FILTER:-}" "$(image_filter_jq)"'
      (.surch.tag // "") as $surch_tag |
      (.runM.baselineTag // "") as $base_tag |
      (.es.tag // "campaign-v1/es:8.6.1") as $es_tag |
      .images[]? | select((.roles // []) as $r |
        (($r | length) == 0)
        or ($r | index($role))
        or (($slot | startswith("m-build-")) and ($r | index("j-dataprep"))))
      | select(((.roles // []) | index("j-dataprep")) or matches_engine($filter; $surch_tag; $base_tag; $es_tag))
      | select(.missing != true) | select(.file) | [(.tag // "-"), .file] | @tsv' "$1"
}

step_images() {
  if is_hi_role && [ "$FORCE" != 1 ] && [ -e "$STATE/images.done" ]; then
    image_identity
    return
  fi
  log "images : docker load, seulement les fichiers que le manifeste nomme pour le rôle ${VM_ROLE:-?} (filtre=${VM_ENGINE_FILTER:-all})"
  local file tarfile n=0
  # Revue W1-11 : charger `$IN/images/*.tar` fait entrer tout ce qui traîne
  # dans le préfixe, y compris des archives d'une passe antérieure portant la
  # même étiquette. L'ordre du glob décidait alors de l'image exécutée. On
  # charge donc la liste du manifeste, et rien d'autre.
  [ -s "$IN/manifest.json" ] || die "manifeste absent : $IN/manifest.json"
  while IFS=$'\t' read -r _ file; do
    [ -n "$file" ] || continue
    tarfile=$IN/$file
    [ -s "$tarfile" ] || die "image annoncée par le manifeste mais absente : $tarfile"
    timeout 900 docker load -i "$tarfile" >/dev/null || die "docker load en échec : $tarfile"
    n=$((n + 1))
  done < <(image_select "$IN/manifest.json")
  [ "$n" -gt 0 ] || die "le manifeste ne nomme aucune image pour le rôle ${VM_ROLE:-?} (filtre=${VM_ENGINE_FILTER:-all}) (W1-11)"
  log "images chargées : $n"
  image_identity
}

h_loaded_config() {
  local tag=$1 expected=$2 seen=$3 tmp api info digest
  [[ "$expected" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  if [ "$seen" = "$expected" ]; then return 0; fi
  # Containerd can expose the manifest ID in .Id. Resolve the local
  # linux/amd64 manifest and verify the config blob bytes from docker save.
  tmp=$(mktemp "$RUN/.image.XXXXXX.tar") || return 1
  local -a platform=()
  api=$(docker version --format '{{.Server.APIVersion}}') || api=
  if [[ "$api" =~ ^1\.([0-9]+)$ ]] && [ "${BASH_REMATCH[1]}" -ge 48 ]; then platform=(--platform linux/amd64); fi
  info=
  if timeout 900 docker save "${platform[@]}" -o "$tmp" "$tag" >/dev/null; then
    info=$(node "$IN/scripts/image-digests.mjs" "$tmp" --allow-legacy) || info=
  fi
  rm -f -- "$tmp"
  digest=$(jq -er 'select(.platform == {os:"linux",architecture:"amd64"} and .config_sha256 == .config_digest)
    | .config_digest' <<< "$info") || return 1
  [ "$digest" = "$expected" ]
}

# ---- identité des images (revue R3) ----------------------------------------
# Le magasin d'images de la VM n'est pas connu d'avance, et l'identifiant qu'il
# rend ne l'est pas non plus : avec le magasin containerd, `docker image
# inspect .Id` vaut le digest d'index pour une image tirée par digest, mais un
# digest de manifeste recalculé localement pour une image tirée par étiquette
# (mesuré sur cette station : `alpine:3` → sha256:69447917…, qui n'est ni le
# digest de configuration ni celui du manifeste). La vérification compare donc
# l'étiquette à ce que porte l'archive (`image-digests.mjs`) : digest de
# configuration (magasin classique), digest du manifeste platform (magasin
# containerd), et à défaut la liste des couches (`rootfs.diff_ids`, identique
# quel que soit le magasin). Le type de magasin et la version de docker sont
# inscrits dans le relevé : c'est ce fichier que G0 lit, pas les RepoDigests.
image_identity() {
  local store version ref tag want id manifest_digest config_digest diff_ids file roles verdict rc=0
  local ndjson=$RUN/images.ndjson
  store=$(docker info --format '{{.Driver}}' 2>/dev/null || echo unknown)
  version=$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)
  : > "$ndjson"
  while IFS=$'\t' read -r ref tag id manifest_digest config_digest diff_ids file roles; do
    [ -n "$ref" ] || continue
    local vue_layers=
    # Les colonnes vides sont écrites `-` par le jq ci-dessous, pas vides :
    # `read` avec IFS=$'\t' traite la TABULATION comme un blanc, donc `a\t\tb`
    # ne rend QUE deux champs. Un manifeste sans `archive.manifest_digest`
    # (magasin containerd, `docker save` au format OCI) décalait alors toutes
    # les colonnes : la recette lisait le digest de configuration dans le champ
    # « manifeste », les diff_ids dans le champ « fichier », et concluait
    # « ECART » sur une image pourtant identique.
    case "$tag" in -) tag= ;; esac
    case "$id" in -) id= ;; esac
    case "$manifest_digest" in -) manifest_digest= ;; esac
    case "$config_digest" in -) config_digest= ;; esac
    case "$file" in -) file= ;; esac
    if [ -n "$tag" ]; then
      want=$(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null || echo absente)
    else
      want=absente
    fi
    verdict=ECART
    if [ "$want" = "absente" ]; then
      verdict=absente
    elif is_hi_role; then
      if h_loaded_config "$tag" "$config_digest" "$want"; then verdict="ok (configuration)"; fi
    elif [ -n "$config_digest" ] && [ "$want" = "$config_digest" ]; then
      verdict="ok (configuration)"
    elif [ -n "$manifest_digest" ] && [ "$want" = "$manifest_digest" ]; then
      verdict="ok (manifeste platform)"
    elif [ -n "$diff_ids" ] && [ "$diff_ids" != "[]" ]; then
      vue_layers=$(docker image inspect --format '{{json .RootFS.Layers}}' "$tag" 2>/dev/null || echo '')
      if [ "$vue_layers" = "$diff_ids" ]; then
        verdict="ok (diff_ids des couches)"
      fi
    fi
    if [ "$verdict" = "ECART" ] || [ "$verdict" = "absente" ]; then
      rc=1
    fi
    jq -nc --arg ref "$ref" --arg tag "$tag" --arg id "$id" \
      --arg manifest_digest "$manifest_digest" --arg config_digest "$config_digest" \
      --arg diff_ids "$diff_ids" --arg want "$want" --arg layers "$vue_layers" \
      --arg verdict "$verdict" --arg file "$file" --arg roles "$roles" \
      '{ref:$ref, tag:$tag, id_workstation:$id, archive_manifest_digest:$manifest_digest,
        archive_config_digest:$config_digest, archive_diff_ids:($diff_ids | fromjson? // []),
        id_vm:$want, vm_diff_ids:($layers | fromjson? // null), verdict:$verdict,
        file:$file, roles:$roles}' \
      >> "$ndjson"
    log "image $tag : $verdict"
  done < <(jq -r --arg role "${VM_ROLE:-?}" --arg filter "${VM_ENGINE_FILTER:-}" "$(image_filter_jq)"'
             (.surch.tag // "") as $surch_tag |
             (.runM.baselineTag // "") as $base_tag |
             (.es.tag // "campaign-v1/es:8.6.1") as $es_tag |
             .images[]? | select((.roles // []) as $r | (($r | length) == 0) or ($r | index($role)))
              | select(matches_engine($filter; $surch_tag; $base_tag; $es_tag))
              | [.ref, (.tag // "-"), (.id // "-"), (.archive.manifest_digest // "-"),
                 (.archive.config_digest // "-"), ((.archive.diff_ids // []) | tojson), (.file // "-"),
                 ((.roles // []) | join(","))] | @tsv' \
           "$IN/manifest.json")
  jq -s --arg store "$store" --arg docker "$version" --arg role "${VM_ROLE:-?}" \
    --arg unpinned "$([ "$ALLOW_UNPINNED" = 1 ] && echo yes || echo no)" \
    --arg at "$(date -u +%FT%TZ)" \
    '{schema:"campaign-v1/image-identity", role:$role, at:$at, docker:{store:$store, version:$docker},
      allow_unpinned:$unpinned, images:.}' "$ndjson" > "$OUT/image-identity.json" \
    || die "écriture de $OUT/image-identity.json en échec"
  [ "$rc" -eq 0 ] || die "identités d'image différentes du manifeste (voir $OUT/image-identity.json)"
}

step_run() {
  case "${VM_ROLE:-}" in
    a|b|c|d|e|g|h|i|j) ;;
    *) die "VM_ROLE doit valoir a, b, c, d, e, g, h, i ou j (reçu : '${VM_ROLE:-}')" ;;
  esac
  local runner="$IN/scripts/run-$VM_ROLE.sh"
  [ -s "$runner" ] || die "runner absent du bundle : $runner"
  # W1-04 : le bit d'exécution ne traverse pas le bucket. `bash` rend la
  # question sans objet ; le chmod reste pour les chemins qui exécutent le
  # fichier directement (diagnostic sur la VM).
  chmod 755 "$runner" 2>/dev/null || true
  block_container_metadata
  # run-c (répétition L2 du bundle 18) : le runner lit BENCH_IN/OUT/RUN, puis
  # `$RUN/bench.env`. Non exportés, il retombait sur `/srv/bench/…` dès que
  # BENCH_ROOT n'est pas le défaut, et mourait sur `mkdir /srv/bench/out/run`
  # avant toute ligne de journal. Sur la VM les valeurs sont les mêmes
  # (`/srv/bench`) : c'est l'exactitude du chemin qui est garantie ici.
  export BENCH_ROOT=$ROOT BENCH_IN=$IN BENCH_OUT=$OUT BENCH_RUN=$RUN
  if is_hi_role; then
    local timer_deadline
    read -r timer_deadline < "$TRUSTED/deadline"
    RUN_DEADLINE_EPOCH=$(( $(date +%s) + RUN_MAX_S - ${C_BOOT_MARGIN_S:-1200} ))
    if [ "$RUN_DEADLINE_EPOCH" -gt "$timer_deadline" ]; then RUN_DEADLINE_EPOCH=$timer_deadline; fi
    export RUN_DEADLINE_EPOCH
  fi
  log "exécution de $runner (échéance runner couche 2, minuteur $STOP_SCRIPT)"
  # setsid : stop.sh doit pouvoir tuer le groupe entier du runner.
  setsid bash "$runner" &
  echo $! > "$RUN/runner.pid"
  wait $! || die "runner en échec (voir $OUT/runner.log et $OUT/pack)"
}

block_container_metadata() {
  # Revue R6 : un conteneur ne doit pas pouvoir lire le user-data de la VM (les
  # clés S3 y auraient vécu) par le service de métadonnées. La règle est posée
  # dans la chaîne DOCKER-USER : trafic des conteneurs seulement, pas celui de
  # l'hôte. Ni les moteurs ni le pilote de charge n'en ont besoin.
  # W1-22 : Scaleway répond deux adresses, `169.254.42.42` et `fd00:42::42`
  # (l'ancienne `169.254.169.254` était la seule bloquée) ; les deux sont
  # bloquées, IPv4 et IPv6.
  local out=$OUT/metadata-block.txt v4="169.254.169.254 169.254.42.42" v6="fd00:42::42" meta
  if ! command -v iptables >/dev/null 2>&1; then
    printf 'absent : iptables introuvable\n' > "$out"
    log "AVERTISSEMENT métadonnées : iptables absent, règle non posée (voir $out)"
    return 0
  fi
  {
    for meta in $v4; do
      iptables -C DOCKER-USER -d "$meta" -j DROP 2>/dev/null \
        || iptables -I DOCKER-USER 1 -d "$meta" -j DROP
    done
    if command -v ip6tables >/dev/null 2>&1; then
      ip6tables -C DOCKER-USER -d "$v6" -j DROP 2>/dev/null \
        || ip6tables -I DOCKER-USER 1 -d "$v6" -j DROP
    fi
    iptables -S DOCKER-USER | grep -F -- "169.254.42.42"
    ip6tables -S DOCKER-USER 2>/dev/null | grep -F -- "fd00:42::42" || true
  } > "$out" 2>&1 && log "métadonnées bloquées pour les conteneurs (169.254.42.42, fd00:42::42)" \
    || log "AVERTISSEMENT métadonnées : règle DOCKER-USER non posée (voir $out)"
}

STEPS=(layout timer packages s3env toolchain inputs images run)

step_can_skip() {
  [ "$FORCE" != 1 ] && [ -e "$STATE/$1.done" ] || return 1
  if is_hi_role; then
    case "$1" in timer|toolchain|inputs|images) return 1 ;; esac
  fi
}

run_one() {
  local name=$1 marker="$STATE/$1.done"
  if step_can_skip "$name"; then
    log "étape $name déjà faite ($marker), sautée"
    return 0
  fi
  CURRENT_STEP=$name
  printf '%s\n' "$name" > "$RUN/current-step" 2>/dev/null || true
  "step_$name"
  mkdir -p "$STATE" && : > "$marker"
  CURRENT_STEP=
}

# ---- dry-run ---------------------------------------------------------------
# Sortie lisible et vérifiable : l'ordre exact, et pour chaque étape les seuls
# chemins qu'elle touche, tous sous $ROOT. `/tmp` ne doit y apparaître nulle
# part : le banc n'y écrit jamais.
dry_run() {
  printf 'bootstrap (dry-run) — VM_ROLE=%s, root=%s, budget=%ss, rollout=%s\n' \
    "${VM_ROLE:-<non défini>}" "$ROOT" "$RUN_MAX_S" "$S3_PREFIX"
  local i=0
  local -A desc=(
    [layout]='arborescence, TMPDIR et XDG_RUNTIME_DIR'
    [timer]='écriture de stop.sh et armement du minuteur (couche 3, en premier)'
    [packages]='apt-get (DPkg::Lock::Timeout) docker.io docker-compose-v2 jq zstd curl, mises à jour masquées, conteneurs de campagne résiduels supprimés'
    [s3env]='attente du secret S3 (mode 600) et listage signé du préfixe'
    [toolchain]='téléchargement de toolchain.tar.zst (curl sigv4) et empreinte user-data'
    [inputs]='téléchargement de inputs/ + corpus, empreintes, battement BOOT.json'
    [images]='docker load, identité des images (config ou manifeste platform)'
    [run]='blocage métadonnées des conteneurs puis exec du runner de rôle'
  )
  local -A paths=(
    [layout]="$IN $OUT $RUN $OUT/corpus"
    [timer]="$STOP_SCRIPT $RUN"
    [packages]="$ROOT"
    [s3env]="$S3_ENV_FILE $RUN/curlrc"
    [toolchain]="$PAYLOAD $IN/toolchain"
    [inputs]="$IN/manifest.json $IN/scripts $IN/images $IN/corpus $OUT/manifest-check.txt $RUN/BOOT.json"
    [images]="$IN/images $IN/manifest.json $OUT/image-identity.json"
    [run]="$IN/scripts/run-$VM_ROLE.sh $RUN/runner.pid $OUT/metadata-block.txt"
  )
  for name in "${STEPS[@]}"; do
    i=$((i + 1))
    printf '%d. %-10s %s\n' "$i" "$name" "${desc[$name]}"
    printf '   path  %s\n' "${paths[$name]}"
    if step_can_skip "$name"; then
      printf '   state sautée (marque %s)\n' "$STATE/$name.done"
    else
      printf '   state à faire\n'
    fi
  done
  printf 'note  le minuteur coupe à %ss via %s (couche 3 du plan)\n' "$RUN_MAX_S" "$STOP_SCRIPT"
  printf 'note  la sentinelle éteint à %ss si aucune poussée S3 n’a réussi, et pousse le journal toutes les %ss\n' "$SENTINEL_STOP_S" "$SENTINEL_JOURNAL_S"
  printf 'note  user-data : VM_ROLE, RUN_MAX_S, MANIFEST_SHA256, TOOLCHAIN_SHA256, S3_PREFIX\n'
  printf 'note  objets : outillage %s, corpus %s, entrées %s\n' "$TOOLCHAIN_KEY" "$CORPUS_KEY" \
    "$( [ -n "$S3_BASE_PREFIX" ] && [ "$S3_BASE_PREFIX" != "$S3_PREFIX" ] && printf '%s/inputs puis %s/inputs par-dessus' "$S3_BASE_PREFIX" "$S3_PREFIX" || printf '%s/inputs' "$S3_PREFIX")"
}

if [ "$DRY" = "1" ]; then
  dry_run
  exit 0
fi

# ---- recettes sans root ----------------------------------------------------
if [ "$MODE" = "emit-helpers" ]; then
  # Écrit stop.sh et le modèle de curlrc dans un répertoire donné, sans root et
  # sans systemd : c'est ce que `bootstrap.test.sh` vérifie (bash -n, raisons,
  # absence de secret en argv).
  mkdir -p "$EMIT_DIR"
  write_stop_sh "$EMIT_DIR"
  chmod 700 "$EMIT_DIR/stop.sh"
  cat > "$EMIT_DIR/curlrc.model" <<'CURLRC'
# Modèle du fichier de configuration curl (mode 600, sous $RUN sur la VM).
# Les valeurs sont remplacées par write_curl_config ; jamais en argv.
user = "<BENCH_S3_ACCESS_KEY>:<BENCH_S3_SECRET_KEY>"
aws-sigv4 = "aws:amz:fr-par:s3"
CURLRC
  printf 'helpers écrits : %s/stop.sh %s/curlrc.model\n' "$EMIT_DIR" "$EMIT_DIR"
  exit 0
fi

if [ "$MODE" = "check-s3env" ]; then
  NO_STOP=1
  mkdir -p "$RUN"
  if wait_s3env; then
    printf 's3env ok : %s\n' "$S3_ENV_FILE"
    exit 0
  fi
  fail_stop "s3env-missing"
fi

if [ "$MODE" = check-output ]; then
  # No sentinel, upload, systemd or Docker. Reuse the exact paginated VM
  # check, without allowing even our own signal before the VM exists.
  NO_STOP=1
  RUN_ID=
  RUN=$(mktemp -d "${TMPDIR:-$PWD}/bench-output.XXXXXXXX")
  CURL_CONFIG=$RUN/curlrc
  trap 'rm -f -- "$CURL_CONFIG" "$RUN/.ls-stale.xml" "$RUN/stop-reason"; rmdir "$RUN"' EXIT
  write_curl_config
  stale_bucket_preflight
  exit 0
fi

if [ "$MODE" = "image-check" ]; then
  # Contrôle d'identité seul, sans docker load ni root : c'est ce que
  # `bootstrap.test.sh` exerce sur une vraie archive `docker save`.
  NO_STOP=1
  mkdir -p "$RUN" "$OUT"
  [ -s "$IN/manifest.json" ] || die "manifeste absent : $IN/manifest.json"
  image_identity
  # Sans ce contrôle, un filtre qui ne retient rien passait pour « ok ».
  jq -e '.images | length > 0' "$OUT/image-identity.json" >/dev/null \
    || die "aucune image à contrôler pour le rôle ${VM_ROLE:-?} (filtre=${VM_ENGINE_FILTER:-all})"
  printf 'identité des images ok : %s\n' "$OUT/image-identity.json"
  exit 0
fi

if [ "$MODE" = "image-select" ]; then
  # Lecture seule : ni docker, ni root, ni écriture.
  [ -s "$SELECT_MANIFEST" ] || { log "manifeste absent : $SELECT_MANIFEST"; exit 2; }
  selection=$(image_select "$SELECT_MANIFEST") || { log "manifeste illisible : $SELECT_MANIFEST"; exit 2; }
  if [ -z "$selection" ]; then
    log "aucune image sélectionnée : slot=${VM_SLOT:--} rôle=${VM_ROLE:-?} filtre=${VM_ENGINE_FILTER:-all}"
    exit 3
  fi
  printf '%s\n' "$selection"
  exit 0
fi

# A lock inside /srv/bench disappears from view when a volume is mounted
# over it. Take one host lock before even looking at the step journal.
slot_lock() {
  exec 8>>"${1:-/run/bench-bootstrap.lock}" || return 1
  flock -n 8
}

slot_locked() {
  [[ /proc/$BASHPID/fd/8 -ef $1 ]] && flock -n 8
}

slot_claim() {
  # Keep a reference to the mount. mkdir is also a persistent claim after a
  # reboot, when the /run lock and all of its descriptors have disappeared.
  cd "$ROOT" || return 1
  [[ ! -e in && ! -L in && ! -e out && ! -L out ]] || return 1
  mkdir -m 700 run
}

slot_services() {
  local device=$1 unit paths pid db fd docker_root
  for unit in docker containerd; do
    paths=$(systemctl show --property=RequiresMountsFor --value "$unit.service") || return 1
    [[ " $paths " == *" $ROOT "* ]] || return 1
  done
  docker_root=$(docker info --format '{{.DockerRootDir}}') || return 1
  [[ $docker_root = /* && $(findmnt -rn -T "$docker_root" -o MAJ:MIN) == "$device" ]] || return 1
  # Verify the running daemon's open metadata DB, not a config file that
  # may not have been applied. Both packaged containerd 1.x and 2.x use Bolt.
  pid=$(systemctl show --property=MainPID --value containerd.service) || return 1
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1
  db=$ROOT/containerd/io.containerd.metadata.v1.bolt/meta.db
  [[ -f $db && $(findmnt -rn -T "$db" -o MAJ:MIN) == "$device" ]] || return 1
  for fd in /proc/"$pid"/fd/*; do
    if [[ $fd -ef $db ]]; then return 0; fi
  done
  return 1
}

slot_storage() {
  local stage=$1 spec device root_device free minimum uuid
  [[ $ROOT == /srv/bench && ! -L $ROOT ]] || return 1
  spec=$(findmnt -rn --fstab -M "$ROOT" -o SOURCE) || return 1
  [[ $spec =~ ^UUID=[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$ ]] || return 1
  if [[ $stage == boot ]] && ! findmnt -rn -M "$ROOT" >/dev/null; then
    # Use only the provider-prepared, persistent fstab entry. Never mkfs,
    # guess a /dev name, or hide data left on the root filesystem.
    [[ -d $ROOT && -z $(ls -A "$ROOT") ]] || return 1
    timeout 45 mount --target "$ROOT" || return 1
  fi
  device=$(findmnt -rn -M "$ROOT" -o MAJ:MIN) || return 1
  root_device=$(findmnt -rn -M / -o MAJ:MIN) || return 1
  uuid=$(findmnt -rn -M "$ROOT" -o UUID) || return 1
  [[ $device =~ ^[0-9]+:[0-9]+$ && $device != "$root_device" &&
     $device == "${SLOT_DEVICE:-$device}" &&
     "uuid=${uuid,,}" == "${spec,,}" &&
     ,$(findmnt -rn -M "$ROOT" -o OPTIONS), == *,rw,* ]] || return 1
  SLOT_DEVICE=$device
  # Allow filesystem overhead and staging. Check free space, not device size.
  case "$VM_SLOT" in
    paired-sample) minimum=18000000000 ;;
    paired-monthly) minimum=120000000000 ;;
    m-build-*) minimum=120000000000 ;;
    *) minimum=80000000000 ;;
  esac
  if [[ -n ${VM_DISK_GB:-} ]]; then
    [[ $VM_DISK_GB =~ ^[1-9][0-9]{1,3}$ ]] || return 1
    if (( VM_DISK_GB * 800000000 > minimum )); then minimum=$((VM_DISK_GB * 800000000)); fi
  fi
  free=$(df -B1 --output=avail "$ROOT" | tail -1) || return 1
  [[ $free =~ ^[[:space:]]*[0-9]+$ ]] && (( free >= minimum )) || return 1
  slot_services "$device" || return 1
  log "slot storage checked ($stage, free bytes $free)"
}

slot_refuse() {
  trap - ERR EXIT
  # Do not write to RUN, invoke fail_stop or leave another publisher armed.
  rm -f /run/bench-slot-admitted
  log "slot storage check failed before $1"
  local pid
  for pid in "${SENTINEL_PID:-}" "${HEARTBEAT_PID:-}"; do
    [[ -n $pid ]] || continue
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  if [[ ${TIMER_ARMED:-} == 1 ]]; then
    systemctl stop bench-stop.timer bench-stop.service >/dev/null 2>&1 || true
  fi
  # Paid slots only. Never source stop.sh or its environment from a lost
  # mount. Reuse the same in-memory cloud-init proof as the detached timer.
  if [[ ${VM_SLOT:-} == m-* && ${NO_STOP:-0} == 0 && ${DRY:-0} == 0 ]] && scaleway_host; then
    guarded_poweroff "slot storage check failed before $1"
  fi
  exit 1
}

# Only these host bindings differ. Kiri cannot admit monthly, run a cloud
# bootstrap, mount a disk or reach a power command through this dispatch.
kiri_storage() {
  # Decimal GB, as in df -B1. Keep the 50 GB floor plus the active
  # working set, and reserve both compressed and unpacked cold layers.
  local free load i minimum=51000000000
  case $1 in
    pull) minimum=54500000000 ;;
    small-pull) minimum=51500000000 ;;
  esac
  for ((i=0; i<120; i++)); do
    read -r load _ < /proc/loadavg || { log "cannot read /proc/loadavg"; return 1; }
    free=$(df -B1 --output=avail / | tail -1) || { log "cannot read disk space"; return 1; }
    [[ $load =~ ^[0-9]+([.][0-9]+)?$ ]] || { log "invalid /proc/loadavg"; return 1; }
    if (( free >= minimum )) && awk -v n="$load" 'BEGIN{exit !(n+0 < 18)}'; then
      log "kiri guard $1 free=$free load=$load"
      return 0
    fi
    if (( i % 20 == 0 )); then log "waiting: $1 free=$free minimum=$minimum load=$load need load <18"; fi
    sleep 3
  done
  log "kiri guard timed out: $1 free=$free minimum=$minimum load=$load need load <18"
  return 1
}

scaleway_host() {
  [[ $EUID == 0 && ! -e /.dockerenv && $(cat /run/cloud-init/cloud-id) == scaleway ]]
}

scale_storage() {
  local status=0
  node "$ROOT/stage/packages/engine-bench/campaign/scale-guard.mjs" check || status=$?
  if (( status == 12 )); then exit 12; fi
  return "$status"
}

pair_host() {
  if [[ $ROOT == /srv/bench ]]; then
    scaleway_host || { log 'expected a Scaleway host, root and cloud-init identity'; return 1; }
    export DOCKER_CONTEXT=default
    endpoint=unix:///var/run/docker.sock
    lock=/run/bench-bootstrap.lock
    storage_probe=slot_storage
  else
    [[ $EUID != 0 && ${DOCKER_CONTEXT:-} == kiri && $VM_SLOT =~ ^paired-(sample|scale)$ &&
       $ROOT =~ ^/home/[^,[:space:]]+/tmp/pair\.[a-zA-Z0-9]{8}$ &&
       $ROOT == "$(pwd -P)" && -O $ROOT && $(stat -c %a "$ROOT") == 700 ]] ||
      { log 'kiri requires non-root, sample mode and an owned 0700 pair directory under worktree tmp'; return 1; }
    endpoint=unix:///run/kiri/docker.sock
    lock=${ROOT%/*}/bench-bootstrap.lock
    storage_probe=kiri_storage
    if [[ $VM_SLOT == paired-scale ]]; then storage_probe=scale_storage; fi
  fi
  [[ $(docker context inspect "$DOCKER_CONTEXT" --format '{{.Endpoints.docker.Host}}') == "$endpoint" ]] ||
    { log 'unexpected Docker context endpoint'; return 1; }
}

if [[ $MODE == rehearse-pair || $MODE == rehearse-monthly || $MODE == rehearse-scale ]]; then
  # No S3 keys and no power commands. The external owner schedules deletion
  # before creation. The same admission code guards both VM paths.
  umask 077
  [[ $# == 1 && -z ${DOCKER_HOST:-} && -z $VM_SLOT && -z $VM_ROLE ]] ||
    { log 'paired bootstrap requires one mode and no DOCKER_HOST, VM_SLOT or VM_ROLE'; exit 2; }
  if [[ $MODE == rehearse-scale ]]; then
    [[ $ROOT != /srv/bench && ${BENCH_PROFILE:-scale} == scale && ${PAIR_SCALE_GUARD_PID:-} == "$PPID" &&
       ${PAIR_SCALE_STEP:-} =~ ^(small|medium|full)$ && -v PAIR_SURCH_IMAGE_ID ]] ||
      { log 'scale requires the local kiri entry point and image'; exit 2; }
  elif [[ -v PAIR_SCALE_STEP ]]; then
    log 'scale settings require --rehearse-scale on kiri'
    exit 2
  elif [[ -v PAIR_SURCH_IMAGE_ID && ( $MODE != rehearse-pair || $ROOT == /srv/bench ) ]]; then
    log 'local surch requires the workstation sample profile'
    exit 2
  fi
  VM_SLOT=paired-sample
  if [[ $MODE == rehearse-monthly ]]; then VM_SLOT=paired-monthly; fi
  if [[ $MODE == rehearse-scale ]]; then VM_SLOT=paired-scale; fi
  pair_host || { log "unrecognized rehearsal host"; exit 2; }
  if [[ $MODE == rehearse-scale ]]; then
    slot_locked "$lock" || { log 'scale requires the launcher lock'; exit 1; }
  else
    slot_lock "$lock" || { log "another bootstrap owns this machine"; exit 1; }
  fi
  "$storage_probe" boot && "$storage_probe" run || { log "disk admission failed"; exit 1; }
  [[ ! -e $RUN && ! -L $RUN ]] || { log "already claimed"; exit 1; }
  [[ ! -L $ROOT/scratch ]] || { log "refusing symlinked scratch directory"; exit 1; }
  install -d -m 0700 "$ROOT/scratch"
  export TMPDIR=$ROOT/scratch
  OUT=$RUN/paired
  BUNDLE_SRC=$ROOT/stage
  SAMPLE=$ROOT/stage/input
  BENCH_REFS_DIR=$ROOT/stage/refs
  # Keep FD 8 and the mount reference until the last removal is verified.
  . "$ROOT/stage/packages/engine-bench/campaign/live-rehearsal.sh" "${PAIR_MODE:---u100}"
  exit 0
fi
[ "$(id -u)" = "0" ] || { log "root required"; exit 1; }
if [[ -n $VM_SLOT ]]; then
  slot_lock || { log "slot bootstrap is already active"; exit 1; }
  slot_storage boot || { log "slot volume missing, wrong, unpinned or too small"; exit 1; }
  # A slot is single-use. A second cloud-init invocation cannot reset a
  # deadline or inherit step markers, signals or a partially built index.
  slot_claim || { log "slot already claimed, fresh volume required"; exit 1; }
fi
mkdir -p "$RUN" "$STATE" "$OUT"
if is_hi_role && [[ -z $VM_SLOT ]]; then
  chmod 700 "$RUN"
  exec 8>"$RUN/bootstrap.lock"
  flock -n 8 || { log "Run ${VM_ROLE^^} bootstrap is already active"; exit 1; }
fi
export TMPDIR=$RUN
export XDG_RUNTIME_DIR=$RUN
trap 'on_error $LINENO' ERR
trap heartbeat_stop EXIT
sentinel_arm
heartbeat_loop &
HEARTBEAT_PID=$!

for name in "${STEPS[@]}"; do
  if [[ -n $VM_SLOT ]] && ! slot_storage "$name"; then
    slot_refuse "$name"
  fi
  run_one "$name"
  if [[ -n $VM_SLOT && $name == s3env ]]; then
    slot_storage admitted || slot_refuse admitted
    printf '%s %s\n' "$RUN_ID" "$SLOT_DEVICE" > /run/bench-slot-admitted
  fi
done
