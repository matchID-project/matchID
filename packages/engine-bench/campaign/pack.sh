#!/usr/bin/env bash
# pack.sh — emballage, empreinte, scan de secrets et poussée des résultats
# d'une VM de campagne.
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B4, B5), §4
# (Collection) et §8 (scan de secrets des sorties) ; revue globale R5 (un hit
# ne doit pas coûter la campagne) et R6 (scan par valeurs, noms complétés).
#
#   pack.sh --role a                 emballe, écrit DONE.json, pousse
#   pack.sh --role a --partial       emballe ce qui existe, PARTIAL.json
#   pack.sh --role a --no-push       emballe seulement (répétition locale)
#
# Contrat de nommage, partagé avec collect.sh (B5) :
#   results/<role>/<run-id>.tar.zst
#   results/<role>/<run-id>.tar.zst.sha256
#   results/<role>/DONE.json | results/<role>/PARTIAL.json
#
# Ne partent jamais dans l'archive : le corpus décompressé (15 Go), le dossier
# de travail du feeder de fair-ab, et l'archive elle-même. Le reste de $OUT
# part tel quel — un rapport manquant est une preuve manquante.
#
# Un secret trouvé n'annule plus l'archive (revue R5) : les fichiers fautifs
# sont DÉPLACÉS vers /srv/bench/quarantine (jamais emballée), listés avec leur
# nombre de correspondances dans secret-scan.json, et l'archive part avec un
# marqueur PARTIAL et la raison `secret-scan`. Une VM se détruit : garder les
# preuves valait mieux que garder le secret, et le secret ne part pas.
#
# Aucun `.env` n'est lu : les noms S3 viennent de /etc/bench/s3.env (mode 600)
# ou de l'environnement, et ne sont jamais affichés.
if [[ ${BENCH_PROFILE:-} == reframe ]]; then exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/handoff.mjs" pack "$@"; fi
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
IN=${BENCH_IN:-/srv/bench/in}
OUT=${BENCH_OUT:-/srv/bench/out}
RUN=${BENCH_RUN:-/srv/bench/run}
[ -s "$RUN/bench.env" ] && . "$RUN/bench.env"
S3_ENV_FILE=${S3_ENV_FILE:-/etc/bench/s3.env}
S3_PREFIX=${S3_PREFIX:-campaign-v1}
S3_ENDPOINT=${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}
# exec-rehearsal (L1) : la région n'arrivait que par bench.env. Lancé par un
# runner hors bootstrap, la poussée mourait sur « S3_REGION: unbound variable ».
S3_REGION=${S3_REGION:-fr-par}
# Quarantaine hors de $OUT : elle n'est jamais emballée, et son contenu ne part
# pas au bucket. Le chemin est inscrit dans secret-scan.json.
QUARANTINE=${BENCH_QUARANTINE:-$(dirname -- "${BENCH_OUT:-/srv/bench/out}")/quarantine}
ROLE=${VM_ROLE:-}
SLOT=${VM_SLOT:-}
MARKER=DONE
PUSH=1
REASON=${REASON:-}
# Attente entre deux essais de poussée. Réglable à 0 par les recettes : sans
# cela, le cas « la poussée échoue » coûte 15 + 30 s par fichier, trois fois.
PUSH_BACKOFF_S=${PUSH_BACKOFF_S:-15}

log() { printf '[pack %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --role) ROLE=${2:?}; shift 2 ;;
    --slot) SLOT=${2:?}; shift 2 ;;
    --partial) MARKER=PARTIAL; shift ;;
    --no-push) PUSH=0; shift ;;
    --push) PUSH=1; shift ;;
    --out) OUT=${2:?}; shift 2 ;;
    # `--reason` peut être vide : run-a.sh le passe toujours, et une campagne
    # qui réussit n'a pas de raison d'échec. `${2:?}` tuait alors tout
    # emballage (`2: parameter null or not set`), donc la poussée et le
    # marqueur DONE : une campagne réussie finissait en FAILED sur le disque.
    --reason) REASON=${2-}; shift 2 ;;
    -h|--help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "option inconnue : $1" ;;
  esac
done
[ -n "$ROLE" ] || die "--role a|b est obligatoire"
if [ -n "$SLOT" ]; then
  [[ "$SLOT" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "--slot invalide : $SLOT"
fi
RESULT_SUB=${SLOT:-$ROLE}
[ -d "$OUT" ] || die "sorties absentes : $OUT"

PACK=$OUT/pack
mkdir -p "$PACK"
HOST=$(hostname -s 2>/dev/null || echo vm)
RUN_ID=${RUN_ID:-${RESULT_SUB}-${HOST}-$(date -u +%Y%m%dT%H%M%SZ)}
ARCHIVE=$PACK/$RUN_ID.tar.zst

# W1-16 : le journal cloud-init n'était jamais emballé, donc un PARTIAL
# n'emportait aucune cause de panne. On le copie dans $OUT avant le scan de
# secrets (il est scanné comme le reste) s'il existe et si le runner n'a pas
# déjà écrit son propre journal.
if [ ! -s "$OUT/runner.log" ] && [ -r /var/log/cloud-init-output.log ] \
   && [ "$(stat -c %s /var/log/cloud-init-output.log 2>/dev/null || echo 0)" -lt 50000000 ]; then
  cp -f /var/log/cloud-init-output.log "$OUT/cloud-init-output.log" 2>/dev/null \
    && log "journal cloud-init copié dans \$OUT (W1-16)"
fi

# W1-17 : UNE liste d'exclusions, partagée avec le repli de stop.sh. Sans
# `./fair-ab/feeder-tmp`, une passe coupée pendant l'indexation embarquait les
# ~15 Go de morceaux du feeder au lieu des preuves.
EXCLUDES=(--exclude='./pack' --exclude='./corpus' --exclude='./feeder-tmp'
          --exclude='./fair-ab/feeder-tmp' --exclude='*/bulk.ndjson')

# La quarantaine ne doit pas se retrouver dans l'archive : si elle est sous
# $OUT, on refuse plutôt que de pousser un secret.
case "$QUARANTINE" in
  "$OUT"/*) die "quarantaine sous \$OUT ($QUARANTINE) : elle partirait dans l'archive" ;;
esac

# ---- scan de secrets AVANT l'archive --------------------------------------
# Deux couches (revue R6).
#   1. VALEURS : les valeurs vivantes des clés S3 sont écrites dans un fichier
#      de motifs mode 600 sous $RUN, `grep -rlF -f` les cherche, puis le
#      fichier est supprimé. Seuls chemins et comptes sont affichés.
#   2. NOMS : `ACCESS_KEY=`, `SECRET_KEY=`, `ACCESS_KEY_ID=` (ajouté : la forme
#      `AWS_ACCESS_KEY_ID=…` passait), clés privées, `.env` recopiés.
SECRET_RE='(ACCESS_KEY|SECRET_KEY|ACCESS_KEY_ID)=[A-Za-z0-9+/]{8,}|BEGIN [A-Z ]*PRIVATE KEY'
SCAN_HITS=()
SCAN_LAYERS=()

scan_secret_values() {
  local envfile=${S3_ENV_FILE} pat=$RUN/.secret-values hits f n local_rc=1
  if [ ! -s "$envfile" ]; then
    log "scan par valeur : sauté (aucun secret S3 sur cette VM)"
    return 0
  fi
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
  hits=$(grep -rIlF -f "$pat" "$OUT" --exclude-dir=pack --exclude-dir=corpus --exclude-dir=feeder-tmp 2>/dev/null || true)
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    n=$(grep -cF -f "$pat" "$f" 2>/dev/null || echo 1)
    SCAN_HITS+=("$f")
    SCAN_LAYERS+=("valeur ($n ligne(s))")
    local_rc=0
  done <<< "$hits"
  rm -f "$pat"
  [ "$local_rc" -eq 0 ] || log "scan par valeur : 0 correspondance"
  return 0
}

scan_secret_names() {
  local hits f n
  hits=$(grep -rIl -E "$SECRET_RE" "$OUT" --exclude-dir=pack --exclude-dir=corpus \
           --exclude-dir=feeder-tmp 2>/dev/null || true)
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    n=$(grep -cE "$SECRET_RE" "$f" 2>/dev/null || echo 1)
    SCAN_HITS+=("$f")
    SCAN_LAYERS+=("motif de noms ($n ligne(s))")
  done <<< "$hits"
  [ -z "$hits" ] && log "scan par noms : 0 correspondance"
  return 0
}

scan_env_files() {
  local f
  # W1-23 : `-not -path '*/pack/*'` teste le chemin COMPLET, donc aussi les
  # ancêtres de $OUT (un $OUT sous `…/pack/…` voyait tout exclu et
  # `pack.test.sh` échouait). On élague le dossier lui-même.
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    SCAN_HITS+=("$f")
    SCAN_LAYERS+=("fichier d'environnement")
  done <<< "$(find "$OUT" -maxdepth 3 -path "$OUT/pack" -prune -o \
                 \( -name '.env' -o -name '*.env' \) -print 2>/dev/null || true)"
  return 0
}

quarantine_hits() {
  # Déplace chaque fichier fautif vers $QUARANTINE, en gardant son chemin
  # relatif, et inscrit la liste dans $OUT/secret-scan.json (chemins et comptes
  # seulement : aucun contenu).
  local i=0 f rel ndjson=$RUN/secret-scan.ndjson
  : > "$ndjson"
  for f in "${SCAN_HITS[@]+"${SCAN_HITS[@]}"}"; do
    rel=${f#"$OUT"/}
    mkdir -p "$QUARANTINE/$(dirname -- "$rel")"
    mv -f -- "$f" "$QUARANTINE/$rel" 2>/dev/null || continue
    jq -nc --arg path "$rel" --arg quarantine "$QUARANTINE/$rel" --arg layer "${SCAN_LAYERS[$i]:-?}" \
      '{path:$path, quarantined_to:$quarantine, layer:$layer}' >> "$ndjson"
    i=$((i + 1))
  done
  jq -s --arg quarantine "$QUARANTINE" --arg at "$(date -u +%FT%TZ)" \
    '{schema:"campaign-v1/secret-scan", at:$at, quarantine:$quarantine, files:., count:length}' \
    "$ndjson" > "$OUT/secret-scan.json"
  printf '%s\n' "$i"
}

scan_secrets() {
  log "scan de secrets : valeurs vivantes, puis motif de noms, puis fichiers .env"
  SCAN_HITS=()
  SCAN_LAYERS=()
  scan_secret_values
  scan_secret_names
  scan_env_files
  if [ "${#SCAN_HITS[@]}" -eq 0 ]; then
    log "scan de secrets : 0 correspondance"
    return 0
  fi
  local n
  n=$(quarantine_hits)
  log "SECRET(S) : $n fichier(s) déplacé(s) vers $QUARANTINE (liste : $OUT/secret-scan.json)"
  log "l'archive part quand même, en PARTIAL, raison secret-scan (revue R5)"
  MARKER=PARTIAL
  REASON=${REASON:-"secret-scan: $n fichier(s) mis en quarantaine"}
  return 1
}

scan_secrets || true

# ---- archive ---------------------------------------------------------------
log "archive : $ARCHIVE"
rm -f "$ARCHIVE" "$ARCHIVE.sha256"
timeout 1800 tar --zstd -cf "$ARCHIVE" "${EXCLUDES[@]}" -C "$OUT" . || die "tar en échec"
( cd "$PACK" && sha256sum "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256" ) || die "sha256 en échec"
SHA=$(awk '{print $1}' "$ARCHIVE.sha256")
BYTES=$(stat -c %s "$ARCHIVE")
log "archive prête : $BYTES octets, sha256 $SHA"

# ---- marqueur --------------------------------------------------------------
SAMPLER_LINES=0
[ -s "$OUT/sampler.ndjson" ] && SAMPLER_LINES=$(wc -l < "$OUT/sampler.ndjson")
PHASES=0
[ -s "$OUT/phases.ndjson" ] && PHASES=$(wc -l < "$OUT/phases.ndjson")
LAST_PHASE=unknown
[ -s "$OUT/phase" ] && LAST_PHASE=$(tr -d '\r\n' < "$OUT/phase")
CAPS=null
if [ -s "$OUT/caps.json" ]; then CAPS=$(cat "$OUT/caps.json"); fi
if [ -z "$REASON" ]; then
  if [ "$MARKER" = "PARTIAL" ]; then
    REASON="stopped before completion (deadline or stop.sh)"
  else
    REASON="run completed"
  fi
fi
SECRET_SCAN=null
[ -s "$OUT/secret-scan.json" ] && SECRET_SCAN=$(cat "$OUT/secret-scan.json")
# `evidence_complete` : la collecte écrit son ordre de destruction dans tous les
# cas (revue R10) ; ce champ dit si les preuves sont complètes.
if [ "$MARKER" = "DONE" ] && [ "$SECRET_SCAN" = "null" ]; then EVIDENCE_COMPLETE=true; else EVIDENCE_COMPLETE=false; fi

jq -n \
  --arg marker "$MARKER" --arg role "$ROLE" --arg slot "$RESULT_SUB" --arg runId "$RUN_ID" \
  --arg at "$(date -u +%FT%TZ)" --arg host "$HOST" --arg reason "$REASON" \
  --arg archive "$(basename "$ARCHIVE")" --arg sha256 "$SHA" --argjson bytes "$BYTES" \
  --arg lastPhase "$LAST_PHASE" --argjson phases "$PHASES" --argjson samplerLines "$SAMPLER_LINES" \
  --argjson caps "$CAPS" --argjson secretScan "$SECRET_SCAN" --argjson complete "$EVIDENCE_COMPLETE" \
  '{marker:$marker, role:$role, slot:$slot, runId:$runId, at:$at, host:$host, reason:$reason,
    evidence_complete:$complete,
    archive:{file:$archive, sha256:$sha256, bytes:$bytes},
    phases:{recorded:$phases, last:$lastPhase}, samplerLines:$samplerLines, caps:$caps,
    secret_scan:$secretScan}' \
  > "$PACK/$MARKER.json" || die "écriture du marqueur en échec"
log "marqueur $MARKER écrit : $PACK/$MARKER.json (evidence_complete=$EVIDENCE_COMPLETE)"

# ---- poussée ---------------------------------------------------------------
if [ "$PUSH" != "1" ]; then
  log "poussée sautée (--no-push) : archive locale seulement"
  exit 0
fi
if [ -z "${BENCH_S3_BUCKET:-}" ] && [ -s "$S3_ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$S3_ENV_FILE"
  export AWS_ACCESS_KEY_ID=$BENCH_S3_ACCESS_KEY AWS_SECRET_ACCESS_KEY=$BENCH_S3_SECRET_KEY
  export AWS_REGION=$S3_REGION AWS_DEFAULT_REGION=$S3_REGION
fi
[ -n "${BENCH_S3_BUCKET:-}" ] || die "BENCH_S3_BUCKET absent : impossible de pousser (B13)"
S5=$(command -v s5cmd || true)
[ -n "$S5" ] || die "s5cmd absent du PATH"
DEST="s3://$BENCH_S3_BUCKET/$S3_PREFIX/results/$RESULT_SUB"

s5_push() {
  # W1-09 : trois tentatives avec attente croissante ; s5cmd a ses propres
  # reprises, mais un échec de poussée ne doit pas emporter l'archive avec la
  # VM au premier accroc réseau.
  local src=$1 key=$2 try
  for try in 1 2 3; do
    if timeout 1800 "$S5" --endpoint-url "$S3_ENDPOINT" cp "$src" "$key" >/dev/null; then
      [ "$try" -gt 1 ] && log "poussée de $(basename "$src") réussie à l'essai $try"
      return 0
    fi
    [ "$try" -lt 3 ] && { log "poussée de $(basename "$src") en échec (essai $try/3), nouvel essai dans $((try * PUSH_BACKOFF_S))s"; sleep $((try * PUSH_BACKOFF_S)); }
  done
  return 1
}

# Le marqueur part en dernier : collect.sh ne télécharge que sur sa présence,
# après le tarball et son empreinte.
s5_push "$ARCHIVE" "$DEST/$(basename "$ARCHIVE")" || die "poussée du tarball en échec"
s5_push "$ARCHIVE.sha256" "$DEST/$(basename "$ARCHIVE").sha256" || die "poussée du .sha256 en échec"
s5_push "$PACK/$MARKER.json" "$DEST/$MARKER.json" || die "poussée du marqueur en échec"
log "poussé : $DEST/ (tarball, sha256, $MARKER.json)"
