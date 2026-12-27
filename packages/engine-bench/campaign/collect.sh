#!/usr/bin/env bash
# collect.sh — collecte des résultats d'une VM et émission de l'ordre de
# destruction. Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B5),
# §4 (Collection) et §8 (preuves de destruction) ; revue globale R10.
#
#   ./collect.sh a --until 2026-12-06T15:00:00Z
#   ./collect.sh a --until ... --interval 300          toutes les 5 min
#   ./collect.sh a --t0 2026-12-06T10:00:00Z           échéance déduite (T0 + 7h)
#   ./collect.sh a --since 2026-12-06T09:55:00Z --expect-host bench-engine-2026-12-a
#   ./collect.sh a --source local:<dir> --once         répétition hors bucket
#
# Boucle jusqu'à `--until` (UTC) : toutes les `--interval` secondes, listage de
# `results/<vm>/`. Dès qu'un marqueur `DONE.json` ou `PARTIAL.json` apparaît :
# téléchargement du tarball et de son `.sha256`, vérification de l'empreinte,
# extraction. Le tarball est celui que le marqueur désigne (`archive.file`).
#
# Un ordre de destruction est TOUJOURS écrit (revue R10) : une VM se détruit
# aussi quand ses preuves sont incomplètes, sinon elle survit jusqu'à la couche
# 4, qui est alors la seule protection. `marker` vaut :
#   DONE          preuves complètes, empreinte vérifiée, archive extraite ;
#   PARTIAL       la VM s'est arrêtée avant la fin (marqueur de pack.sh) ;
#   NONE          aucune preuve cohérente avant `--until` :
#                 ordre écrit, `evidence_complete: no`.
# `BOOT.json` (poussé par bootstrap.sh après les entrées) distingue « encore en
# démarrage » de « morte » : tant qu'il est seul, on attend.
#
# Canal de l'ordre (revue R10) : matchid envoie l'ordre à la session k8s, k8s
# exécute §8 et renvoie le reçu, swarm vérifie le délai (30 min, plan l.194-197).
# Ce contrat est recopié dans l'ordre lui-même.
#
# Le contrat de nommage est celui de pack.sh (B4) :
#   results/<vm>/<run-id>.tar.zst   results/<vm>/<run-id>.tar.zst.sha256
#   results/<vm>/DONE.json | results/<vm>/PARTIAL.json
#
# `--source local:<dir>` sert aux répétitions : le dossier doit contenir
# `results/<vm>/` comme le préfixe S3. Aucun secret n'est lu ni affiché : en
# mode S3, les noms viennent de l'environnement (BENCH_S3_*, mappés en AWS_*
# quand ceux-ci sont absents : sur la station, `/etc/bench/s3.env` n'existe
# pas) et ne sont jamais imprimés.
#
# Codes de sortie : 0 collecte faite ; 1 échec générique ; 3 aucun marqueur
# avant l'échéance (l'ordre NONE est alors écrit) ; 4 listage S3 refusé
# (identifiants, bucket, endpoint) — et dans ce cas AUCUN ordre n'est écrit.
if [[ ${BENCH_PROFILE:-} == reframe ]]; then exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/handoff.mjs" collect "$@"; fi
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
MATCHID_SRC=$(cd -- "$B/../../.." && pwd)
CAMPAGNE=$MATCHID_SRC/tmp/studies/es-to-rust/campaign-v1
OUT=${OUT:-$CAMPAGNE/results}
# run C : la VM C pousse sous son propre préfixe (`campaign-v1-c`, bundle 18) ;
# le défaut suit le rôle, plus bas, sauf S3_PREFIX explicite.
S3_PREFIX_GIVEN=${S3_PREFIX:-}
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
S3_REGION=${S3_REGION:-fr-par}
INTERVAL=300
UNTIL=
ONCE=0
SOURCE=
VM=
SLOT=
SINCE=
EXPECT_HOST=
T0=
FORCE=0
# review-fix3 F7 : borne de sécurité PAR RÔLE. L'ancienne borne (T0 + 23400 +
# 1800 = T0+7:00 pour tous les rôles) tombait au moment exact où la couche 3 de
# la VM A démarre son emballage, et 30 min AVANT l'échéance du runner B : un
# ordre NONE à la borne pouvait détruire une VM qui emballait (A) ou mesurait
# encore (B). Borne = T0 + RUN_MAX_S du rôle (minuteur de couche 3, mêmes
# valeurs que bootstrap.sh) + emballage de stop.sh (timeout 900 s de pack.sh)
# + 3 essais de poussée (15 s puis 30 s, pack.sh) + marge. A ≈ T0+7:25,
# B ≈ T0+7:55, tous deux avant la couche 4 k8s (T0+8:00). Sert à REFUSER un
# `--until` trop tôt (W1-27).
STOP_PACK_S=${STOP_PACK_S:-900}
PUSH_RETRY_S=${PUSH_RETRY_S:-45}
COLLECT_MARGIN_S=${COLLECT_MARGIN_S:-555}
# 3 essais par téléchargement, 1/2/4 s d'attente (revue R10).
RETRY_BASE_S=${RETRY_BASE_S:-1}

log() { printf '[collect %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }
# Code distinct pour une erreur d'accès au bucket (revue W1-19) : `collect.sh`
# s'arrête bruyamment au lieu d'écrire un ordre NONE, qui ferait détruire une VM
# dont les preuves sont dans le bucket mais illisibles.
die_auth() { log "FAIL: $*"; exit 4; }

while [ $# -gt 0 ]; do
  case "$1" in
    --slot) SLOT=${2:?}; shift 2 ;;
    --until) UNTIL=${2:?}; shift 2 ;;
    --interval) INTERVAL=${2:?}; shift 2 ;;
    --source) SOURCE=${2:?}; shift 2 ;;
    --out) OUT=${2:?}; shift 2 ;;
    --since) SINCE=${2:?}; shift 2 ;;
    --expect-host) EXPECT_HOST=${2:?}; shift 2 ;;
    --t0) T0=${2:?}; shift 2 ;;
    --force) FORCE=1; shift ;;
    --once) ONCE=1; shift ;;
    -h|--help) sed -n '2,42p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "option inconnue : $1" ;;
    *) VM=$1; shift ;;
  esac
done
[ -n "$VM" ] || die "usage : collect.sh <vm> [--slot <slot>] --until <iso8601> --since <iso8601> --expect-host <motif> [--interval 300] [--source local:<dir>] [--once]"
case "$VM" in a|b|c|d|e|g|h|i|j) ;; *) die "vm doit valoir a, b, c, d, e, g, h, i ou j (reçu : $VM)" ;; esac
if [ -n "$SLOT" ]; then
  [[ "$SLOT" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "--slot invalide : $SLOT"
fi
RESULT_SUB=${SLOT:-$VM}
# Sans ce défaut, `collect.sh c` listait campaign-v1/results/c/ (vide pour
# toujours) et finissait par un ordre NONE alors que les preuves étaient sous
# campaign-v1-c/results/c/.
case "$VM" in
  c) S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-c} ;;
  d) S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-d} ;;
  e) S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-e} ;;
  g) S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-g} ;;
  h) S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-h} ;;
  i) S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-i} ;;
  j)
    if [ -n "$SLOT" ]; then
      S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-m}
    else
      S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1-j}
    fi
    ;;
  *) S3_PREFIX=${S3_PREFIX_GIVEN:-campaign-v1} ;;
esac
# Minuteur de couche 3 du rôle (bootstrap.sh : a 25200 s, b 27000 s, c 18900 s).
case "$VM" in
  b) ROLE_RUN_MAX_S=${RUN_MAX_S:-27000} ;;
  c|d) ROLE_RUN_MAX_S=${RUN_MAX_S:-18900} ;;
  e) ROLE_RUN_MAX_S=${RUN_MAX_S:-28800} ;;
  g) ROLE_RUN_MAX_S=${RUN_MAX_S:-${RUN_MAX_G:-21600}} ;;
  h) ROLE_RUN_MAX_S=${RUN_MAX_S:-${RUN_MAX_H:-12000}} ;;
  i) ROLE_RUN_MAX_S=${RUN_MAX_S:-${RUN_MAX_I:-9000}} ;;
  j)
    case "$SLOT" in
      m-build-*) ROLE_RUN_MAX_S=${RUN_MAX_S:-${RUN_MAX_BUILD_M:-4800}} ;;
      m-*) ROLE_RUN_MAX_S=${RUN_MAX_S:-${RUN_MAX_M:-2400}} ;;
      *) ROLE_RUN_MAX_S=${RUN_MAX_S:-${RUN_MAX_J:-9600}} ;;
    esac
    ;;
  *) ROLE_RUN_MAX_S=${RUN_MAX_S:-25200} ;;
esac
SAFE_AFTER_T0_S=$(( ROLE_RUN_MAX_S + STOP_PACK_S + PUSH_RETRY_S + COLLECT_MARGIN_S ))
ZONE=${BENCH_ZONE:-fr-par-2}
if [ "$VM" = h ] || [ "$VM" = i ] || [ "$VM" = j ]; then ZONE=${BENCH_ZONE:-fr-par-1}; fi
[[ "$ZONE" =~ ^fr-par-[123]$ ]] || die "zone invalide"

FLAVOR=BASIC3-X4C-16G
DISK_GB=100
case "$SLOT" in
  m-build-*) FLAVOR=PRO2-L; DISK_GB=150 ;;
esac

mkdir -p "$OUT/$RESULT_SUB"
ORDER=$OUT/$RESULT_SUB/destroy-order-$RESULT_SUB.md

# ---- source : bucket S3 ou dossier local -----------------------------------
S5CMD=
S3_BUCKET=
setup_source() {
  # W1-19 : sur la station de travail, `BENCH_S3_*` vient de `.env` et
  # `/etc/bench/s3.env` n'existe pas : s5cmd partait sans identifiants, le
  # listage échouait en silence et la boucle concluait `NONE` alors que les
  # preuves étaient dans le bucket. On mappe donc les noms à chaque fois que
  # les variables AWS_* ne sont pas déjà posées, quelle que soit la source.
  if [ -z "${AWS_ACCESS_KEY_ID:-}" ]; then
    if [ -s /etc/bench/s3.env ]; then
      # shellcheck disable=SC1091
      . /etc/bench/s3.env
    fi
    if [ -n "${BENCH_S3_ACCESS_KEY:-}" ] && [ -n "${BENCH_S3_SECRET_KEY:-}" ]; then
      export AWS_ACCESS_KEY_ID=$BENCH_S3_ACCESS_KEY AWS_SECRET_ACCESS_KEY=$BENCH_S3_SECRET_KEY
      export AWS_REGION=${S3_REGION:-fr-par} AWS_DEFAULT_REGION=${S3_REGION:-fr-par}
      log "identifiants S3 posés depuis BENCH_S3_* (valeurs non affichées)"
    fi
  fi
  case "$SOURCE" in
    local:*)
      LOCAL_ROOT=${SOURCE#local:}
      [ -d "$LOCAL_ROOT/results/$RESULT_SUB" ] || die "source locale sans results/$RESULT_SUB : $LOCAL_ROOT"
      log "source locale : $LOCAL_ROOT/results/$RESULT_SUB"
      ;;
    ''|s3*)
      [ -n "${BENCH_S3_BUCKET:-}" ] || die "BENCH_S3_BUCKET absent (secret S3 non fourni ; B13)"
      S3_BUCKET=$BENCH_S3_BUCKET
      S5CMD=$(command -v s5cmd || true)
      [ -n "$S5CMD" ] || die "s5cmd absent du PATH"
      log "source S3 : s3://$S3_BUCKET/$S3_PREFIX/results/$RESULT_SUB/"
      ;;
    *) die "source non reconnue : $SOURCE (attendu local:<dir> ou s3)" ;;
  esac
}

list_remote() {
  # W1-19 : on ne cache plus l'erreur. Une erreur d'authentification ou de
  # bucket (exit 4 de s5cmd, ou message explicite) termine la collecte avec un
  # message, jamais par un ordre NONE trompeur.
  #
  # `list_remote` est appelé DANS une substitution de commande
  # (`listing=$(list_remote)`) : un `exit` n'y tue que la sous-couche, et la
  # boucle principale écrivait ensuite son ordre NONE. L'erreur est donc
  # déposée dans `$OUT/$VM/.s5cmd-fatal`, que `try_collect` relit dans le
  # shell principal avant de décider quoi que ce soit.
  if [ -n "${LOCAL_ROOT:-}" ]; then
    ls -1 "$LOCAL_ROOT/results/$RESULT_SUB" 2>/dev/null || true
    return 0
  fi
  local errfile=$OUT/$RESULT_SUB/.s5cmd-list.err fatal=$OUT/$RESULT_SUB/.s5cmd-fatal rc=0
  mkdir -p "$OUT/$RESULT_SUB"
  rm -f "$fatal"
  timeout 120 "$S5CMD" --endpoint-url "$S3_ENDPOINT" ls "s3://$S3_BUCKET/$S3_PREFIX/results/$RESULT_SUB/" \
    > "$OUT/$RESULT_SUB/.s5cmd-list.out" 2> "$errfile" || rc=$?
  if [ "$rc" -ne 0 ]; then
    case "$rc" in
      4|5|15)
        printf 'listage S3 refusé (s5cmd exit %s : accès, bucket ou endpoint) — voir %s\n' "$rc" "$errfile" > "$fatal"
        die_auth "listage S3 refusé (s5cmd exit $rc : accès, bucket ou endpoint) — voir $errfile"
        ;;
    esac
    if grep -qiE 'AccessDenied|NoSuchBucket|InvalidAccessKeyId|SignatureDoesNotMatch|NoCredentialProviders' "$errfile" 2>/dev/null; then
      printf 'listage S3 en erreur (accès, bucket ou identifiants) : s5cmd exit %s — voir %s\n' "$rc" "$errfile" > "$fatal"
      die_auth "listage S3 en erreur (accès, bucket ou identifiants) : s5cmd exit $rc — voir $errfile"
    fi
    # Bucket vide : s5cmd sort en erreur sans qu'aucun objet n'existe. On le
    # dit et on continue d'attendre.
    if grep -qiE 'no object found|not found' "$errfile" 2>/dev/null; then
      rm -f "$OUT/$RESULT_SUB/.s5cmd-list.out"
      return 0
    fi
    log "AVERTISSEMENT listage S3 : s5cmd exit $rc (voir $errfile), on réessaie"
    return 0
  fi
  awk '{name = $NF; sub(/^.*\//, "", name); if (name != "") print name}' "$OUT/$RESULT_SUB/.s5cmd-list.out"
  rm -f "$OUT/$RESULT_SUB/.s5cmd-list.out"
}

fetch() {
  # fetch <nom-distant> <chemin-local>
  local name=$1 dest=$2
  if [ -n "${LOCAL_ROOT:-}" ]; then
    cp -f "$LOCAL_ROOT/results/$RESULT_SUB/$name" "$dest"
  else
    timeout 1800 "$S5CMD" --endpoint-url "$S3_ENDPOINT" cp \
      "s3://$S3_BUCKET/$S3_PREFIX/results/$RESULT_SUB/$name" "$dest" >/dev/null
  fi
}

fetch_retry() {
  # Un accroc réseau ne doit pas terminer la collecte (revue R10) : 3 essais.
  local name=$1 dest=$2 try=0 wait=$RETRY_BASE_S
  while [ "$try" -lt 3 ]; do
    try=$((try + 1))
    if fetch "$name" "$dest"; then
      [ "$try" -gt 1 ] && log "téléchargement de $name réussi à l'essai $try"
      return 0
    fi
    if [ "$try" -lt 3 ]; then
      log "téléchargement de $name en échec (essai $try/3), nouvel essai dans ${wait}s"
      sleep "$wait"
      wait=$((wait * 2))
    fi
  done
  log "téléchargement de $name en échec après 3 essais"
  return 1
}

sha_of() { sha256sum "$1" | cut -d' ' -f1; }

# ---- ordre de destruction (§8) --------------------------------------------
write_order() {
  # write_order <marqueur> <fichier-marqueur> <run-id> <tarball> <sha> <preuves:yes|no> <notes>
  local marker=$1 marker_file=$2 run_id=$3 tarball=$4 sha=$5 complete=$6 notes=${7:-}
  local at
  at=$(date -u +%FT%TZ)
  {
    printf '# Destruction order — VM %s\n\n' "$RESULT_SUB"
    printf -- '- Issued (UTC): %s\n' "$at"
    printf -- '- Marker: %s\n' "$marker"
    printf -- '- Evidence complete: %s\n' "$complete"
    if [ -n "$run_id" ]; then printf -- '- Run id: %s\n' "$run_id"; fi
    if [ -n "$tarball" ]; then
      printf -- '- Evidence: %s (%s)\n' "$(basename "$tarball")" "${sha:-absent}"
    else
      printf -- '- Evidence: none\n'
    fi
    printf -- '- Collected under: %s\n\n' "$OUT/$RESULT_SUB"
    if [ -n "$notes" ]; then
      printf 'Notes:\n\n%s\n\n' "$notes"
    fi
    if [ -n "$marker_file" ] && [ -s "$marker_file" ]; then
      printf 'Marker payload:\n\n```json\n%s\n```\n\n' "$(cat "$marker_file")"
    fi
    printf '## Channel (revue R10, plan §8)\n\n'
    printf '1. matchid sends this order to the k8s session ("destroy VM %s, order attached").\n' "$RESULT_SUB"
    printf '2. k8s runs the §8 deletion below and returns the receipt: command time, empty listings,\n'
    printf '   server / volume / IPv4 identifiers.\n'
    printf '3. swarm checks the delay: receipt within 30 min of the order (plan l.194-197).\n'
    printf '   No receipt in 30 min is a campaign incident, not a VM left to layer 4.\n\n'
    printf '## Resources to destroy (plan §8, plan §4 layer 4)\n\n'
    printf '| Resource | Name | Action |\n|---|---|---|\n'
    printf '| server | `bench-engine-2026-12-%s` | delete with volumes and IP (%s, %s) |\n' "$RESULT_SUB" "$FLAVOR" "$ZONE"
    printf '| volume | %s GB sbs_5k of the server | deleted with the server (`with-volumes=all`) |\n' "$DISK_GB"
    printf '| IPv4 | flexible IP of the server | deleted with the server (`with-ip=true`) |\n\n'
    printf 'Then, empty listings in project `tests`, zone `%s`:\n\n' "$ZONE"
    printf '```bash\n'
    printf 'scw instance server list zone=%s project-id=<tests> name=bench-engine-2026-12\n' "$ZONE"
    printf 'scw instance ip list zone=%s project-id=<tests>\n' "$ZONE"
    printf 'scw block volume list zone=%s project-id=<tests>\n' "$ZONE"
    printf 'scw instance volume list zone=%s project-id=<tests>\n' "$ZONE"
    printf 'scw block snapshot list zone=%s project-id=<tests>\n' "$ZONE"
    printf '```\n\n'
    printf 'Bucket `bench-engine-2026-12-surch` and IAM key `bench-engine-2026-12-s3` are destroyed at closure\n'
    printf '(Sat 2026-12-12), not per VM (ledger.md).\n'
  } > "$ORDER"
  log "ordre de destruction écrit : $ORDER (marker $marker, evidence_complete $complete)"
}

order_already_good() {
  [ -s "$ORDER" ] && grep -qE '^- Marker: (DONE|PARTIAL|SHA-MISMATCH)$' "$ORDER"
}

marker_is_fresh() {
  # W1-06 : un `DONE.json` laissé dans le bucket par une répétition (L1) était
  # pris pour celui de la passe en cours — collect.sh téléchargeait l'archive
  # de 10 000 documents et écrivait « evidence complete: yes », k8s détruisait
  # la VM en pleine mesure. `--since` rejette un marqueur trop ancien,
  # `--expect-host` un marqueur d'une autre machine.
  local f=$1 at host ts since_ts
  at=$(jq -r '.at // empty' "$f" 2>/dev/null || true)
  host=$(jq -r '.host // empty' "$f" 2>/dev/null || true)
  if [ -n "$EXPECT_HOST" ]; then
    case "${host:-}" in
      $EXPECT_HOST) ;;
      *) log "marqueur ignoré : hôte '${host:-?}' (attendu $EXPECT_HOST)"; return 1 ;;
    esac
  fi
  if [ -n "$SINCE" ]; then
    [ -n "$at" ] || { log "marqueur ignoré : pas d'horodatage .at, impossible de le dater (--since)"; return 1; }
    ts=$(date -u -d "$at" +%s 2>/dev/null || echo 0)
    since_ts=$(date -u -d "$SINCE" +%s 2>/dev/null || echo 0)
    if [ "${ts:-0}" -lt "${since_ts:-0}" ]; then
      log "marqueur ignoré : $at est antérieur à --since $SINCE (passe précédente)"
      return 1
    fi
  fi
  return 0
}

# ---- un passage ------------------------------------------------------------
try_collect() {
  local listing marker name run_id tarball sha_file expected bytes actual complete notes
  listing=$(list_remote)
  # Refus d'accès au bucket : `list_remote` tourne dans une sous-couche (voir
  # plus haut), donc c'est ici que l'erreur devient fatale — AVANT tout ordre.
  if [ -s "$OUT/$RESULT_SUB/.s5cmd-fatal" ]; then
    die_auth "$(cat "$OUT/$RESULT_SUB/.s5cmd-fatal")"
  fi
  [ -n "$listing" ] || { log "rien dans results/$RESULT_SUB/ pour l'instant"; return 2; }
  marker=
  # DONE.json l'emporte : il dit que la campagne est allée au bout. PARTIAL.json
  # n'est qu'un repli quand la VM s'est arrêtée avant la fin.
  for name in $(printf '%s\n' "$listing" | awk -F/ '{print $NF}'); do
    case "$name" in
      DONE.json) marker=$name ;;
      PARTIAL.json) [ -z "$marker" ] && marker=$name ;;
    esac
  done
  if [ -z "$marker" ]; then
    case "$listing" in
      *READY.json*) log "VM $RESULT_SUB prête (READY.json présent, attente marqueur final)" ;;
      *BOOT.json*) log "VM $RESULT_SUB encore en démarrage (BOOT.json seul, pas de marqueur)" ;;
      *) log "pas encore de marqueur (DONE.json / PARTIAL.json) et pas de BOOT.json" ;;
    esac
    return 2
  fi
  # review-fix3 F7 : un ordre autre que NONE (DONE, PARTIAL) fait
  # détruire la VM. Il n'est écrit que si le marqueur est daté (--since) et
  # attribué à la bonne machine (--expect-host) : sans ces deux bornes, un
  # marqueur laissé par une répétition passerait pour celui de la passe en cours.
  if [ -z "$SINCE" ] || [ -z "$EXPECT_HOST" ]; then
    die "marqueur $marker présent, mais --since et --expect-host sont obligatoires pour écrire un ordre autre que NONE (aucun ordre écrit)"
  fi
  fetch_retry "$marker" "$OUT/$RESULT_SUB/$marker" || return 2
  if ! marker_is_fresh "$OUT/$RESULT_SUB/$marker"; then
    rm -f "$OUT/$RESULT_SUB/$marker"
    log "marqueur de passe antérieure : on garde la boucle ouverte"
    return 2
  fi

  local archive_fields
  archive_fields=$(jq -er '.archive |
    select((.file | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9._-]*\\.tar\\.zst$")) and
           (.sha256 | type == "string" and test("^[0-9a-f]{64}$")) and
           (.bytes | type == "number" and . > 0 and floor == .)) |
    [.file, .sha256, (.bytes | tostring)] | @tsv' "$OUT/$RESULT_SUB/$marker" 2>/dev/null) \
    || { log "Invalid archive metadata in $marker; will retry"; return 2; }
  IFS=$'\t' read -r name expected bytes <<< "$archive_fields"
  if ! printf '%s\n' "$listing" | grep -qxF "$name" ||
     ! printf '%s\n' "$listing" | grep -qxF "$name.sha256"; then
    log "Archive or sidecar named by $marker is missing; will retry"
    return 2
  fi
  log "tarball désigné par le marqueur : $name ($marker)"
  run_id=${name%.tar.zst}
  tarball=$OUT/$RESULT_SUB/$name
  sha_file=$tarball.sha256
  log "marqueur $marker, run $run_id : téléchargement"
  fetch_retry "$name.sha256" "$sha_file.part" || return 2
  if ! awk -v digest="$expected" -v file="$name" '
    NR == 1 && NF == 2 && $1 == digest && ($2 == file || $2 == "*" file) { valid = 1 }
    END { exit !(NR == 1 && valid) }
  ' "$sha_file.part"; then
    log "Archive name or digest differs between marker and sidecar; will retry"
    rm -f "$sha_file.part"
    return 2
  fi
  fetch_retry "$name" "$tarball.part" || return 2
  actual=$(sha_of "$tarball.part")
  if [ "$(stat -c %s "$tarball.part")" != "$bytes" ] || [ "$actual" != "$expected" ]; then
    log "Archive size or digest differs from marker and sidecar; will retry"
    rm -f "$tarball.part" "$sha_file.part"
    return 2
  fi
  mv -f "$tarball.part" "$tarball"
  mv -f "$sha_file.part" "$sha_file"
  log "sha256 vérifié : $actual"

  rm -rf "$OUT/$RESULT_SUB/$run_id"
  mkdir -p "$OUT/$RESULT_SUB/$run_id"
  if ! timeout 900 tar -xf "$tarball" -C "$OUT/$RESULT_SUB/$run_id"; then
    log "extraction impossible : l'ordre est écrit quand même (revue R10)"
    notes=$(printf -- '- sha256 verified: %s\n- Extraction FAILED: the tree is incomplete, the tarball is intact.\n' "$actual")
    write_order "$(printf '%s' "$marker" | sed 's/\.json$//')" "$OUT/$RESULT_SUB/$marker" "$run_id" "$tarball" "$actual" no "$notes"
    return 0
  fi
  complete=yes
  [ "$marker" = "PARTIAL.json" ] && complete=no
  notes=$(printf -- '- sha256 verified: %s\n- Extracted to: %s\n' "$actual" "$OUT/$RESULT_SUB/$run_id")
  write_order "$(printf '%s' "$marker" | sed 's/\.json$//')" "$OUT/$RESULT_SUB/$marker" "$run_id" "$tarball" "$actual" "$complete" "$notes"
  return 0
}

# ---- boucle ----------------------------------------------------------------
setup_source
# W1-27 : `--until` était libre, et la valeur « fin nominale » (T0+4:30) est
# plus tôt que l'échéance réelle du runner (T0+6:30) plus la poussée. Un
# opérateur qui l'utilisait faisait écrire un ordre `NONE` et détruisait une VM
# qui mesurait encore. Avec `--t0`, l'échéance est calculée, et une valeur plus
# courte est refusée sans `--force`.
DEADLINE=0
if [ -n "$T0" ]; then
  local_t0=$(date -u -d "$T0" +%s) || die "--t0 illisible : $T0 (ISO 8601 UTC attendu)"
  SAFE_UNTIL=$(( local_t0 + SAFE_AFTER_T0_S ))
  if [ -z "$UNTIL" ]; then
    UNTIL=$(date -u -d "@$SAFE_UNTIL" +%Y-%m-%dT%H:%M:%SZ)
    log "--until déduit de --t0 : $UNTIL (rôle $VM : T0 + $(( SAFE_AFTER_T0_S / 60 )) min)"
  else
    req=$(date -u -d "$UNTIL" +%s) || die "--until illisible : $UNTIL"
    if [ "$req" -lt "$SAFE_UNTIL" ] && [ "$FORCE" != "1" ]; then
      die "--until $UNTIL est plus tôt que T0 + $(( SAFE_AFTER_T0_S / 60 )) min (rôle $VM) : la VM peut encore mesurer ou emballer (utiliser --force pour passer outre)"
    fi
  fi
fi
if [ -n "$UNTIL" ]; then
  DEADLINE=$(date -u -d "$UNTIL" +%s) || die "--until illisible : $UNTIL (ISO 8601 UTC attendu)"
fi

finish_without_marker() {
  # Rien d'exploitable : on écrit un ordre `NONE` quand même (revue R10), sauf
  # si un ordre exploitable existe déjà. W1-27 : l'ordre nomme la dernière
  # phase connue (HEARTBEAT.json) et l'âge du dernier signe de vie, pour que
  # « encore en mesure » ne se confonde pas avec « bloqué ».
  if order_already_good; then
    log "ordre exploitable déjà écrit : conservé ($ORDER)"
    return 0
  fi
  local notes listing hb=0
  listing=$(list_remote)
  notes=$(printf -- '- No complete marker, sidecar and archive set in results/%s/.\n' "$RESULT_SUB")
  case "$listing" in
    *BOOT.json*)
      notes="$notes- BOOT.json is present: the VM booted. It may still be measuring, or stuck.\n"
      ;;
    *)
      notes="$notes- No BOOT.json either: the VM failed before its inputs step, or never started.\n"
      ;;
  esac
  if printf '%s\n' "$listing" | grep -qxF HEARTBEAT.json; then
    if fetch_retry HEARTBEAT.json "$OUT/$RESULT_SUB/HEARTBEAT.json"; then
      hb=1
      notes="$notes- Last heartbeat: phase $(jq -r '.phase // "?"' "$OUT/$RESULT_SUB/HEARTBEAT.json" 2>/dev/null) at $(jq -r '.at // "?"' "$OUT/$RESULT_SUB/HEARTBEAT.json" 2>/dev/null) (budget left $(jq -r '.budget_left_s // "?"' "$OUT/$RESULT_SUB/HEARTBEAT.json" 2>/dev/null)s).\n"
    fi
  fi
  [ "$hb" = "1" ] || notes="$notes- No heartbeat object: the runner never reached its first phase.\n"
  write_order NONE "" "" "" "" no "$notes"
}

while :; do
  try_collect
  rc=$?
  if [ "$rc" -eq 0 ]; then
    log "collecte terminée pour la VM $RESULT_SUB"
    exit 0
  fi
  if [ "$ONCE" = "1" ]; then
    log "un seul passage demandé et rien d'exploitable"
    finish_without_marker
    exit 3
  fi
  if [ "$DEADLINE" -gt 0 ] && [ "$(date -u +%s)" -ge "$DEADLINE" ]; then
    log "échéance $UNTIL atteinte sans preuves cohérentes"
    finish_without_marker
    exit 3
  fi
  log "nouvel essai dans ${INTERVAL}s"
  sleep "$INTERVAL"
done
