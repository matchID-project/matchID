#!/usr/bin/env bash
# run-b.test.sh — recette de run-b.sh (B10) sans conteneur, sans VM.
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §4 (B10, done-check).
#
# Ce que la recette prouve, dans l'ordre :
#   1. le script se lit (`bash -n`) et `--help` rend le déroulé complet ;
#   2. un argument inconnu sort en 2, avec l'usage sur la sortie d'erreur ;
#   3. `--dry-run` sort en 0, écrit le plan, ne lance AUCUNE commande docker et
#      ne produit pas d'archive : c'est le mode de relecture ;
#   4. le contrat de preuve (`expected-files-b.txt`) échoue sur un $OUT vide et
#      passe dès que chaque motif existe — donc la liste est satisfiable et les
#      globs correspondent à ce que le runner écrit vraiment ;
#   5. `--check-expected` ne touche à rien : ni phases.ndjson, ni dry-run.txt.
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/.
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-run-b}
IN=$W/in
RUN=$W/run
OUT=$W/out

log() { printf '[run-b.test] %s\n' "$*"; }
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
RC=0

rm -rf "$W"
mkdir -p "$IN" "$RUN" "$OUT"

# `run-b.sh` lit ses entrées par défaut sous /srv/bench : la recette les déplace
# toutes sous $W, préflight compris (sauté en `--dry-run`).
b() {
  BENCH_IN="$IN" BENCH_OUT="$OUT" BENCH_RUN="$RUN" timeout 120 bash "$B/run-b.sh" "$@"
}

# ---- 1. lecture et aide ----------------------------------------------------
log "cas 1 : bash -n et --help"
if bash -n "$B/run-b.sh" 2> "$W/syntax.log"; then ok "bash -n"; else fail "bash -n (voir $W/syntax.log)"; fi
if b --help > "$W/help.txt" 2>&1; then ok "--help sort en 0"; else fail "--help ne sort pas en 0"; fi
for motif in 'ingest' 'parity' 'surch-restore' 'squeeze-surch-<MiB>' 'squeeze-es-<MiB>' '--check-expected' '--local'; do
  grep -qF -- "$motif" "$W/help.txt" && ok "aide : $motif documenté" || fail "aide : $motif absent"
done
grep -qF 'set -euo' "$W/help.txt" && fail "aide : fuite du corps du script" || ok "aide : bornée au commentaire d'en-tête"

# ---- 2. argument inconnu ---------------------------------------------------
log "cas 2 : argument inconnu"
b --pas-un-drapeau > "$W/bad.out" 2> "$W/bad.err"
rc=$?
[ "$rc" -eq 2 ] && ok "code de sortie 2" || fail "code de sortie $rc au lieu de 2"
grep -q 'usage :' "$W/bad.err" && ok "usage sur la sortie d'erreur" || fail "usage absent"

# ---- 3. plan à blanc -------------------------------------------------------
log "cas 3 : --dry-run"
b --dry-run > "$W/dry.out" 2> "$W/dry.err"
rc=$?
[ "$rc" -eq 0 ] && ok "--dry-run sort en 0" || fail "--dry-run sort en $rc (voir $W/dry.err)"
grep -q 'préflight d.environnement sauté' "$W/dry.err" && ok "préflight sauté en mode plan" || fail "préflight non sauté"
# L'ordre du plan §4, du premier au dernier acte.
precedent=0
for acte in ingest idle parity surch-load es-load surch-snapshot surch-restore surch-restored-load restored-parity pack; do
  ligne=$(grep -n "\"phase\":\"$acte\"" "$OUT/dry-run.txt" | head -1 | cut -d: -f1)
  if [ -z "$ligne" ]; then fail "phase $acte absente du plan"; precedent=-1; break; fi
  if [ "$ligne" -lt "$precedent" ]; then fail "phase $acte hors de l'ordre du plan"; break; fi
  precedent=$ligne
done
[ "$precedent" -gt 0 ] && ok "les dix actes sont planifiés dans l'ordre"
grep -q 'DRY docker' "$OUT/dry-run.txt" && fail "plan : une commande docker exécutée" || ok "plan : aucune commande docker"
[ -e "$OUT/pack" ] && fail "plan : une archive a été écrite" || ok "plan : aucune archive"
[ -e "$OUT/phases.ndjson" ] && fail "plan : phases.ndjson ouvert" || ok "plan : phases.ndjson intact"

# ---- 4. contrat de preuve --------------------------------------------------
log "cas 4 : contrat de preuve"
# `--dry-run` a laissé `squeeze.json` : le contrat se vérifie sur un $OUT neuf.
rm -rf "$OUT"
mkdir -p "$OUT"
b --check-expected > "$W/check-vide.out" 2> "$W/check-vide.err"
rc=$?
[ "$rc" -eq 1 ] && ok "$OUT vide : sortie 1" || fail "$OUT vide : sortie $rc au lieu de 1"
manquants=$(tail -1 "$W/check-vide.err" | sed -n 's/.*manquants : \([0-9]*\) .*/\1/p')
attendus=$(grep -cvE '^[[:space:]]*(#|$)' "$B/expected-files-b.txt")
[ "$manquants" = "$attendus" ] && ok "$attendus motifs absents signalés" || fail "$manquants motifs signalés pour $attendus attendus"

# Chaque motif est matérialisé : un `*` devient `auto`, le reste est littéral.
while IFS= read -r motif; do
  case "$motif" in ''|'#'*) continue ;; esac
  fichier=${motif//\*/auto}
  mkdir -p "$OUT/$(dirname -- "$fichier")"
  : > "$OUT/$fichier"
done < "$B/expected-files-b.txt"
b --check-expected > "$W/check-plein.out" 2> "$W/check-plein.err"
rc=$?
[ "$rc" -eq 0 ] && ok "$OUT complet : sortie 0" || fail "$OUT complet : sortie $rc (voir $W/check-plein.err)"

# Un motif reposant sur un glob doit vraiment en dépendre.
rm -f "$OUT/oracle-auto.json"
b --check-expected > /dev/null 2> "$W/check-glob.err"
rc=$?
[ "$rc" -eq 1 ] && ok "glob oracle-*.json : absence détectée" || fail "glob oracle-*.json : absence non détectée"
grep -q 'oracle-\*\.json' "$W/check-glob.err" && ok "le motif absent est nommé" || fail "motif absent non nommé"
: > "$OUT/oracle-auto.json"

# ---- 5. --check-expected est en lecture seule ------------------------------
log "cas 5 : --check-expected n'écrit rien"
rm -f "$OUT/dry-run.txt" "$OUT/phases.ndjson" "$OUT/phase"
b --check-expected > /dev/null 2>&1
[ -e "$OUT/dry-run.txt" ] || [ -e "$OUT/phases.ndjson" ] || [ -e "$OUT/phase" ] \
  && fail "check-expected a écrit un journal" || ok "aucun journal ouvert"

# ---- 6. R7 — environnement des deux conteneurs surch -----------------------
# Rien n'est supposé : le fichier d'environnement est écrit par `write_surch_env`
# (TOUJOURS ; clés S3 seulement si S3 est actif) puis lu par `start_surch` pour
# les DEUX conteneurs. review-fix3 F10(b) : un seul jeu d'arguments
# (`surch_env_args`) pour tout conteneur surch, budgets d'indexation compris.
log "cas 6 : R7/F10(b) — env de bench-surch et bench-surch-restored"
sed -n '/^SURCH_ENV_REQUIRED=/p' "$B/run-b.sh" > "$W/env_required.sh"
for fn in load_s3 write_surch_env surch_env_args surch_docker_run start_surch; do
  sed -n "/^$fn() {/,/^}/p" "$B/run-b.sh" > "$W/$fn.sh"
  [ -s "$W/$fn.sh" ] && ok "fonction $fn extraite" || fail "fonction $fn introuvable dans run-b.sh"
done
mkdir -p "$W/bin" "$W/out" "$W/out/run" "$W/run"
cat > "$W/s3-factice.env" <<'EOF'
BENCH_S3_BUCKET=factice-bucket
BENCH_S3_ACCESS_KEY=AKIAFACTICEKEY
BENCH_S3_SECRET_KEY=factice-secret-key
EOF
chmod 600 "$W/s3-factice.env"
S3_ENV_FILE="$W/s3-factice.env" RUN="$W/run" W="$W" bash -c '
set -o pipefail
log() { :; }
die() { printf "die %s\n" "$*" >&2; return 1; }
. "$W/load_s3.sh"; . "$W/write_surch_env.sh"
load_s3 || exit 1
write_surch_env || exit 1
printf "%s\n" "$SURCH_ENV" > "$W/surch-env-path.txt"
' > "$W/r7-env.log" 2>&1
# Sans secret S3 (répétition locale) : le fichier existe quand même, sans clé.
mkdir -p "$W/run-nos3"
S3_ENV_FILE="$W/absent.env" RUN="$W/run-nos3" W="$W" bash -c '
log() { :; }
die() { printf "die %s\n" "$*" >&2; return 1; }
S3_ON=0
. "$W/load_s3.sh"; . "$W/write_surch_env.sh"
load_s3 && write_surch_env
' > "$W/r7-env-nos3.log" 2>&1
noms0=$(cut -d= -f1 "$W/run-nos3/.surch.env" 2>/dev/null | sort | tr '\n' ' ')
[ "$noms0" = "SURCH_DATA_DIR SURCH_POSTINGS_DISK SURCH_SOURCE_COMPRESS " ] \
  && ok "sans S3 : fichier d'env écrit quand même (SURCH_DATA_DIR survit au redémarrage), aucune clé S3" \
  || fail "sans S3 : env = '$noms0'"
rc=$?
[ "$rc" -eq 0 ] && ok "load_s3 s'exécute" || fail "load_s3 en échec (voir $W/r7-env.log)"
ENVF=$(cat "$W/surch-env-path.txt" 2>/dev/null || true)
[ -s "${ENVF:-/nonexistent}" ] && ok "fichier d'env écrit" || fail "fichier d'env absent"
noms=$(cut -d= -f1 "${ENVF:-/nonexistent}" 2>/dev/null | sort | tr '\n' ' ')
for attendu in SURCH_DATA_DIR SURCH_POSTINGS_DISK SURCH_SOURCE_COMPRESS \
               SURCH_S3_CLIENT_DEFAULT_ACCESS_KEY SURCH_S3_CLIENT_DEFAULT_SECRET_KEY; do
  case " $noms " in *" $attendu "*) ok "env : $attendu" ;; *) fail "env : $attendu absent ($noms)" ;; esac
done
[ "$(stat -c %a "${ENVF:-/nonexistent}" 2>/dev/null)" = "600" ] && ok "fichier d'env en 600" || fail "fichier d'env lisible par tous"

cat > "$W/bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${DOCKER_ARGS:-/dev/null}"
if [ "$1" = inspect ]; then
  case "$*" in *Config.Env*) printf 'SURCH_DATA_DIR\nSURCH_PORT\n' ;; *) printf 'id-factice\n' ;; esac
fi
exit 0
EOF
cat > "$W/bin/curl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$W/bin/docker" "$W/bin/curl"
DOCKER_ARGS="$W/docker-args.txt" OUT="$W/out" NET=bench-net MEM_ENGINE=4608m CPUSET_SURCH=1 \
  SURCH_ENV="$ENVF" SURCH_IMAGE=campaign-v1/surch:sha-4a578ce DRY=0 LOCAL=1 \
  RESTORED_NAME=bench-surch-restored W="$W" PATH="$W/bin:$PATH" bash -c '
set -uo pipefail
log() { :; }
die() { printf "die %s\n" "$*" >&2; return 1; }
phase() { :; }
record_caps() { :; }
record_env_names() { :; }
surch_conditions_record() { printf "%s\n" "$1" >> "$W/conditions.txt"; }
prepare_surch_volume() { :; }
wait_http() { :; }
run() { "$@"; }
. "$W/env_required.sh"; . "$W/surch_env_args.sh"; . "$W/surch_docker_run.sh"
. "$W/start_surch.sh"
start_surch bench-surch bench-surch-data 17700 1 || exit 1
start_surch bench-surch-restored bench-surch-restored-data 17702 1 || exit 1
' > "$W/r7-start.log" 2>&1
rc=$?
[ "$rc" -eq 0 ] && ok "start_surch s'exécute pour les deux conteneurs" || fail "start_surch en échec (voir $W/r7-start.log)"
indexant=$(grep -m1 'run -d --name bench-surch ' "$W/docker-args.txt" || true)
restaure=$(grep -m1 'run -d --name bench-surch-restored ' "$W/docker-args.txt" || true)
case "$indexant" in *"--env-file $ENVF"*) ok "indexant : --env-file du fichier validé" ;; *) fail "indexant sans --env-file ($indexant)" ;; esac
case "$restaure" in *"--env-file $ENVF"*) ok "restauré : --env-file du fichier validé" ;; *) fail "restauré sans --env-file ($restaure)" ;; esac
case "$indexant" in *SURCH_FLUSH_BUDGET_BYTES=268435456*) ok "indexant : budgets d'indexation" ;; *) fail "indexant sans budgets d'indexation" ;; esac
# review-fix3 F10(b) : le restauré reçoit l'env validé COMPLET.
for v in $(sed -n 's/^SURCH_ENV_REQUIRED="\(.*\)"$/\1/p' "$W/env_required.sh"); do
  case "$restaure" in *"-e $v="*) : ;; *) case "$v" in SURCH_DATA_DIR|SURCH_POSTINGS_DISK|SURCH_SOURCE_COMPRESS)
    grep -q "^$v=" "$ENVF" || fail "restauré : $v ni en -e ni dans le fichier d'env" ;; *) fail "restauré sans $v" ;; esac ;; esac
done
case "$restaure" in *SURCH_FLUSH_BUDGET_BYTES=268435456*) ok "restauré : env validé complet, budgets d'indexation compris (F10b)" ;; *) fail "restauré sans budgets ($restaure)" ;; esac
case "$indexant" in *"-e SURCH_ELASTIC_PRODUCT_COMPAT=1"*) ok "indexant : SURCH_ELASTIC_PRODUCT_COMPAT" ;; *) fail "indexant sans product compat" ;; esac

# ---- 7. R9 — le binaire d'oracle doit prouver son délai --------------------
# `b1_oracle` abandonne au premier dépassement de son délai interne de 5 s et
# ne rend aucun rapport. Un oracle non attesté laisse C2 ouverte : le runner
# doit le dire, et refuser une attestation fausse.
log "cas 7 : R9 — attestation du délai de b1_oracle"
sed -n '/^oracle_attestation() {/,/^}/p' "$B/run-b.sh" > "$W/oracle_attestation.sh"
[ -s "$W/oracle_attestation.sh" ] && ok "fonction oracle_attestation extraite" || fail "fonction oracle_attestation introuvable"
mkdir -p "$W/oracle"
printf 'binaire factice\n' > "$W/oracle/b1_oracle"
chmod +x "$W/oracle/b1_oracle"
SHA=$(sha256sum "$W/oracle/b1_oracle" | cut -d' ' -f1)
essai_attestation() {
  ORACLE="$W/oracle/b1_oracle" ORACLE_ATTESTATION="$W/oracle/b1_oracle.patch.json" \
  ORACLE_TIMEOUT_MIN_S=120 W="$W" bash -c '
  set -o pipefail
  log() { printf "[oracle] %s\n" "$*" >&2; }
  . "$W/oracle_attestation.sh"
  command -v oracle_attestation > /dev/null || exit 127
  oracle_attestation
  rc=$?
  printf "ORACLE_TIMEOUT_S=%s\n" "${ORACLE_TIMEOUT_S:-absent}" > "$W/attestation-derniere.txt"
  exit "$rc"
  ' > "$W/attestation.log" 2>&1
}
rm -f "$W/oracle/b1_oracle.patch.json"
essai_attestation
rc=$?
[ "$rc" -eq 3 ] && ok "sans attestation : code 3 (non attesté, pas silencieux)" || fail "sans attestation : code $rc au lieu de 3"
grep -q 'sans attestation' "$W/attestation.log" && ok "sans attestation : dit" || fail "sans attestation : rien dit"
printf '{"schema":"bench.oracle-patch.v1","search_timeout_s":120,"binary_sha256":"%s"}\n' "$SHA" > "$W/oracle/b1_oracle.patch.json"
essai_attestation
rc=$?
[ "$rc" -eq 0 ] && ok "attestation 120 s conforme : code 0" || fail "attestation conforme : code $rc"
grep -q 'ORACLE_TIMEOUT_S=120' "$W/attestation-derniere.txt" && ok "délai retenu : 120 s" || fail "délai non retenu"
printf '{"schema":"bench.oracle-patch.v1","search_timeout_s":5,"binary_sha256":"%s"}\n' "$SHA" > "$W/oracle/b1_oracle.patch.json"
essai_attestation
rc=$?
[ "$rc" -eq 1 ] && ok "délai 5 s : code 1 (binaire par défaut refusé)" || fail "délai 5 s : code $rc au lieu de 1"
printf '{"schema":"bench.oracle-patch.v1","search_timeout_s":120,"binary_sha256":"%s"}\n' "$(printf '0%.0s' $(seq 1 64))" > "$W/oracle/b1_oracle.patch.json"
essai_attestation
rc=$?
[ "$rc" -eq 1 ] && ok "empreinte qui ne correspond pas : code 1 (attestation périmée)" || fail "empreinte fausse : code $rc au lieu de 1"

# ---- 8. R8 — budgets de la VM B -------------------------------------------
# L'ingestion 28,9 M au profil 30 × 500 vaut ~66 min au débit corrigé : un
# créneau de 50 min et un timeout de 75 min étaient trop courts.
log "cas 8 : R8 — budgets et règles de coupe"
grep -q 'T_INGEST=7200' "$B/run-b.sh" && ok "ingestion : timeout 120 min" || fail "T_INGEST non porté à 7200"
grep -q 'CUT_SQUEEZE_S=$(( 2 \* 3600 + 30 \* 60 ))' "$B/run-b.sh" && ok "coupe étranglement à T0+2:30" || fail "coupe étranglement absente"
grep -q 'CUT_RESTORED_ROUNDS_S=$(( 3 \* 3600 ))' "$B/run-b.sh" && ok "rounds restaurés à 1 après T0+3:00" || fail "coupe des rounds restaurés absente"
grep -q 'RUN_MAX_S:-25200' "$B/run-b.sh" && ok "échéance VM B T0+7:00" || fail "échéance VM B absente"
grep -q 'DEFER_SQUEEZE=1' "$B/run-b.sh" && ok "étranglement sauté au-delà de la coupe" || fail "DEFER_SQUEEZE absent"
grep -q 'T_SQUEEZE=1800' "$B/run-b.sh" && ok "chaque étouffement a son budget" || fail "T_SQUEEZE absent"
# Chaque commande longue connue est bornée : `timeout` sur la ligne ou la
# précédente (les appels sont écrits sur deux lignes).
a_timeout() {
  local motif=$1 ligne
  ligne=$(grep -n -- "$motif" "$B/run-b.sh" | head -1 | cut -d: -f1)
  if [ -z "$ligne" ]; then fail "site introuvable : $motif"; return; fi
  if sed -n "${ligne}p" "$B/run-b.sh" | grep -q 'timeout' \
     || sed -n "$(( ligne - 1 ))p" "$B/run-b.sh" | grep -q 'timeout'; then
    ok "bornée : $motif"
  else
    fail "sans timeout : $motif"
  fi
}
a_timeout 'node "$B/bulk.mjs"'
a_timeout 'tsx "$DRIVER"'
a_timeout '"$ORACLE" --url-es'
a_timeout 'node "$ENGINE_BENCH/replay.mjs"'
a_timeout 'node "$ENGINE_BENCH/compare.mjs"'
a_timeout 'node "$B/temoins-28M.mjs"'
a_timeout '"$RESTORED_URL/_snapshot/campaigndepot/$SNAP_NAME/_restore'

# ---- 9. P4 — ingestion séquentielle, un moteur à la fois -------------------
log "cas 9 : P4 — un seul moteur ingère"
l_es=$(grep -n 'ingest_engine es "\$ES_URL"' "$B/run-b.sh" | head -1 | cut -d: -f1)
l_stop=$(grep -n 'stop_engine "\$ES_NAME"' "$B/run-b.sh" | head -1 | cut -d: -f1)
l_surch=$(grep -n 'ingest_engine surch "\$SURCH_URL"' "$B/run-b.sh" | head -1 | cut -d: -f1)
if [ -n "$l_es" ] && [ -n "$l_stop" ] && [ -n "$l_surch" ] && [ "$l_es" -lt "$l_stop" ] && [ "$l_stop" -lt "$l_surch" ]; then
  ok "ordre ES seul ($l_es) → arrêt ES ($l_stop) → surch seul ($l_surch)"
else
  fail "ordre d'ingestion non séquentiel ($l_es / $l_stop / $l_surch)"
fi
grep -q -- '--ingest-order sequential' "$B/run-b.sh" && ok "bulk.mjs appelé en séquentiel" || fail "--ingest-order sequential absent"
grep -q 'ingest_mode: args.ingestOrder' "$B/bulk.mjs" && ok "bulk.mjs déclare ingest_mode" || fail "ingest_mode non déclaré par bulk.mjs"
grep -q -- '--docs "\$DOCS" --concurrency "\$CONCURRENCY"' "$B/run-b.sh" && ok "profil 30 × 500 du client de production" || fail "profil d'ingestion non conforme"

# ---- 10. R13 — isolation d'alias ------------------------------------------
log "cas 10 : R13 — isolation d'alias entre les deux piles"
sed -n '/^check_alias_isolation() {/,/^}/p' "$B/run-b.sh" > "$W/check_alias_isolation.sh"
[ -s "$W/check_alias_isolation.sh" ] && ok "fonction check_alias_isolation extraite" || fail "fonction check_alias_isolation introuvable"
cat > "$W/bin/docker" <<'EOF'
#!/usr/bin/env bash
# docker logs --tail 4000 <proxy> : le journal vient de l'environnement.
if [ "$1" = logs ]; then
  for dernier in "$@"; do :; done
  case "$dernier" in
    engine-bench-ext-es-proxy) printf '%s\n' "${FAKE_LOG_ES:-}" ;;
    engine-bench-ext-surch-proxy) printf '%s\n' "${FAKE_LOG_SURCH:-}" ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 0
EOF
chmod +x "$W/bin/docker"
essai_isolation() {
  rm -f "$W/out/alias-isolation.json"
  OUT="$W/out" ES_NAME=bench-es SURCH_NAME=bench-surch DRY=0 W="$W" PATH="$W/bin:$PATH" \
  FAKE_LOG_ES="$1" FAKE_LOG_SURCH="$2" bash -c '
  set -uo pipefail
  log() { :; }
  phase() { :; }
  . "$W/check_alias_isolation.sh"
  check_alias_isolation
  ' > "$W/isolation.log" 2>&1
  jq -r '.ok' "$W/out/alias-isolation.json" 2>/dev/null || printf 'absent\n'
}
[ "$(essai_isolation 'amis vers bench-es:9200' 'amis vers bench-surch:9200')" = "true" ] \
  && ok "journaux propres : isolation prouvée" || fail "journaux propres : isolation non prouvée"
[ "$(essai_isolation 'amis vers bench-surch:9200' 'amis vers bench-surch:9200')" = "false" ] \
  && ok "le proxy ES qui voit bench-surch casse l'isolation" || fail "fuite d'alias non détectée"
# analysis-b : le proxy s'appelle engine-bench-ext-<côté>-proxy (compose.ext.yml) ;
# l'ancien nom (engine-bench-proxy-<côté>) rendait un journal vide, ok=null.
essai_isolation 'amis vers bench-es:9200' 'amis vers bench-surch:9200' > /dev/null
jq -e '[.sides[].proxy] == ["engine-bench-ext-es-proxy","engine-bench-ext-surch-proxy"] and ([.sides[].log_lines] | all(. > 0))' "$W/out/alias-isolation.json" >/dev/null 2>&1 \
  && grep -q 'container_name: engine-bench-ext-${EXT_SIDE:?}-proxy' "$B/compose.ext.yml" \
  && ok "isolation d'alias : journaux lus sur engine-bench-ext-{es,surch}-proxy (nom de compose.ext.yml)" \
  || fail "nom du proxy : $(jq -c '[.sides[] | {proxy, log_lines}]' "$W/out/alias-isolation.json" 2>/dev/null)"

# ---- 11. R15 — le cache de pages ne doit pas échapper au cap ---------------
log "cas 11 : R15 — vidage du cache avant chaque jambe"
sed -n '/^drop_caches() {/,/^}/p' "$B/run-b.sh" > "$W/drop_caches.sh"
[ -s "$W/drop_caches.sh" ] && ok "fonction drop_caches extraite" || fail "fonction drop_caches introuvable"
essai_drop() {
OUT="$W/out" LOCAL="$1" W="$W" bash -c '
  set -o pipefail
  log() { :; }
  . "$W/drop_caches.sh"
  drop_caches avant-surch-load
  ' >> "$W/out/cache-vidages.txt" 2> "$W/drop.log"
}
rm -f "$W/out/cache-vidages.txt"
essai_drop 1
local_ligne=$(tail -1 "$W/out/cache-vidages.txt" 2>/dev/null || true)
case "$local_ligne" in *'"applied":false'*) ok "L3 : vidage sauté et dit" ;; *) fail "L3 : vidage non tracé ($local_ligne)" ;; esac
mkdir -p "$W/bin-id"
printf '#!/usr/bin/env bash\nprintf "0\\n"\n' > "$W/bin-id/id"
chmod +x "$W/bin-id/id"
OUT="$W/out" LOCAL=0 W="$W" PATH="$W/bin-id:$PATH" bash -c '
  set -o pipefail
  log() { :; }
  . "$W/drop_caches.sh"
  drop_caches avant-es-load
  ' >> "$W/out/cache-vidages.txt" 2> "$W/drop-root.log"
root_ligne=$(tail -1 "$W/out/cache-vidages.txt" 2>/dev/null || true)
case "$root_ligne" in *'"applied":true'*|*'écriture refusée'*|*'"applied":false'*) ok "root hors VM : tentative tracée" ;; *) fail "root : rien de tracé ($root_ligne)" ;; esac
[ "$(grep -c . "$W/out/cache-vidages.txt" 2>/dev/null)" -ge 2 ] && ok "deux moments tracés" || fail "tracé incomplet"
grep -q 'drop_caches avant-surch-load' "$B/run-b.sh" && grep -q 'drop_caches avant-es-load' "$B/run-b.sh" \
  && ok "vidage avant chaque jambe de service" || fail "vidage absent d'une jambe"

# ---- 12. R16 — provenance du corpus de charge ------------------------------
log "cas 12 : R16 — empreinte du corpus de charge"
sed -n '/^write_load_provenance() {/,/^}/p' "$B/run-b.sh" > "$W/write_load_provenance.sh"
[ -s "$W/write_load_provenance.sh" ] && ok "fonction write_load_provenance extraite" || fail "fonction write_load_provenance introuvable"
printf '[{"q":"a"}]\n' > "$W/out/load-corpus.json"
OUT="$W/out" B="$B" W="$W" SETS=50 SEED=42 bash -c '
set -uo pipefail
log() { :; }
LOAD="$OUT/load-corpus.json"
LOAD_PROVENANCE="$OUT/load-corpus-provenance.json"
. "$W/write_load_provenance.sh"
write_load_provenance
' >> "$W/r16.log" 2>&1
prov="$W/out/load-corpus-provenance.json"
sha_attendu=$(sha256sum "$W/out/load-corpus.json" | cut -d' ' -f1)
jq -e --arg sha "$sha_attendu" '.schema == "bench.load-corpus.v1" and .sha256 == $sha and .sets == 50 and .seed == 42' "$prov" >/dev/null 2>&1 \
  && ok "provenance : schéma, sha256, jeux et graine" || fail "provenance incorrecte ($(cat "$prov" 2>/dev/null))"

# bundle 17 (R16) : le générateur écrit le nom du fichier lu dans la
# description ; le FIFO doit donc s'appeler comme le corpus décompressé de la
# VM A (`deces-28M.ndjson`), sinon l'empreinte diffère pour des requêtes
# identiques (répétition : `corpus.fifo` → 6b921335…, VM A → 2cf56ab3…).
# `prepare_load` est EXTRAITE et exécutée, avec un `tsx` factice qui lit tout le
# FIFO et rend le nom qu'il a reçu.
R16=$W/r16-fifo
mkdir -p "$R16/bin" "$R16/run" "$R16/out/run"
sed -n '/^prepare_load() {/,/^}/p' "$B/run-b.sh" > "$R16/prepare_load.sh"
printf '{"NOM":"MARTIN"}\n' | zstd -q -o "$R16/deces-28M.ndjson.zst"
cat > "$R16/bin/tsx" <<'TSX'
#!/usr/bin/env bash
n=$(wc -l < "${!#}")
printf '{"lu":"%s","lignes":%s}\n' "$(basename -- "${!#}")" "$n"
TSX
chmod 755 "$R16/bin/tsx"
PATH="$R16/bin:$PATH" RUN="$R16/run" OUT="$R16/out" CORPUS_ZST="$R16/deces-28M.ndjson.zst" bash -c '
set -Eeuo pipefail
DRY=0 T_PARITY=60 SETS=50 SEED=42 MATCHID_SRC=/nonexistent SURCH_REPO=/nonexistent
LOAD="$OUT/run/load-corpus.json"
phase() { :; }; log() { :; }; write_load_provenance() { :; }; die() { echo "die $*" >&2; exit 1; }
. "$1"; prepare_load' _ "$R16/prepare_load.sh" > "$R16/log" 2>&1
jq -e '.lu == "deces-28M.ndjson" and .lignes == 1' "$R16/out/run/load-corpus.json" >/dev/null 2>&1 \
  && ok "R16 : le générateur lit un FIFO nommé deces-28M.ndjson (même description que la VM A), corpus lu en entier" \
  || fail "R16 : nom vu par le générateur : $(cat "$R16/out/run/load-corpus.json" 2>/dev/null) $(tail -2 "$R16/log")"
[ -z "$(find "$R16/run" -type p 2>/dev/null)" ] && ok "R16 : FIFO retiré après génération" || fail "R16 : FIFO resté dans \$RUN"
# run-c (répétition L2) : l'extrait 10k est un `.gz` ; le FIFO ne doit pas
# garder ce suffixe (le générateur décompresserait du NDJSON nu).
printf '{"NOM":"MARTIN"}\n{"NOM":"DUPONT"}\n' | gzip -c > "$R16/slice-10000-backend.ndjson.gz"
rm -f "$R16/out/run/load-corpus.json"
PATH="$R16/bin:$PATH" RUN="$R16/run" OUT="$R16/out" CORPUS_ZST="$R16/slice-10000-backend.ndjson.gz" bash -c '
set -Eeuo pipefail
DRY=0 T_PARITY=60 SETS=50 SEED=42 MATCHID_SRC=/nonexistent SURCH_REPO=/nonexistent
LOAD="$OUT/run/load-corpus.json"
phase() { :; }; log() { :; }; write_load_provenance() { :; }; die() { echo "die $*" >&2; exit 1; }
. "$1"; prepare_load' _ "$R16/prepare_load.sh" > "$R16/log-gz" 2>&1
jq -e '.lu == "slice-10000-backend.ndjson" and .lignes == 2' "$R16/out/run/load-corpus.json" >/dev/null 2>&1 \
  && ok "extrait .gz : FIFO slice-10000-backend.ndjson (NDJSON nu, sans suffixe compressé)" \
  || fail "extrait .gz : $(cat "$R16/out/run/load-corpus.json" 2>/dev/null) $(tail -2 "$R16/log-gz")"

# ---- 13. image : le tag de run-b.sh suit bundle.sh ------------------------
# `bundle.sh` étiquette l'image tirée par digest ; un décalage entre les deux
# fait échouer le préflight de la VM sur une image absente.
log "cas 13 : tag de l'image surch, run-b.sh contre bundle.sh"
tag_bundle=$(sed -n 's/^SURCH_TAG=${SURCH_TAG:-\(.*\)}$/\1/p' "$B/bundle.sh" | head -1)
tag_runb=$(sed -n 's/^SURCH_IMAGE_DEFAULT=\(.*\)$/\1/p' "$B/run-b.sh" | head -1)
[ -n "$tag_bundle" ] && [ "$tag_bundle" = "$tag_runb" ] \
  && ok "même image : $tag_bundle" || fail "image désaccordée : run-b.sh=$tag_runb bundle.sh=$tag_bundle"

# ---- 14. volume surch : le montant doit appartenir à `nonroot` ------------
# `surch-api` tourne en `nonroot` (65532) et l'image ne porte pas de `/data` :
# un volume docker neuf est donc créé en root:root, et dès que R7 ajoute
# `SURCH_DATA_DIR=/data` le conteneur meurt sur `Permission denied
# /data/indices` (constaté sur le leg local du 06/12). Le volume est
# préparé avant le `docker run`.
log "cas 14 : volume surch attribué à nonroot"
sed -n '/^prepare_surch_volume() {/,/^}/p' "$B/run-b.sh" > "$W/prepare_surch_volume.sh"
[ -s "$W/prepare_surch_volume.sh" ] && ok "fonction prepare_surch_volume extraite" || fail "prepare_surch_volume introuvable"
mkdir -p "$W/bin14"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "${DOCKER_ARGS:-/dev/null}"\nexit 0\n' > "$W/bin14/docker"
chmod +x "$W/bin14/docker"
rm -f "$W/docker-args.txt"
OUT="$W/out" DRY=0 LOCAL=1 W="$W" SURCH_UID=65532 SURCH_GID=65532 CHOWN_IMAGE=alpine:3 \
  DOCKER_ARGS="$W/docker-args.txt" PATH="$W/bin14:$PATH" bash -c '
  set -uo pipefail
  log() { :; }
  die() { printf "die %s\n" "$*" >&2; return 1; }
  run() { "$@"; }
  . "$W/prepare_surch_volume.sh"
  prepare_surch_volume bench-surch-data
' >> "$W/r14-volume.log" 2>&1
rc=$?
[ "$rc" -eq 0 ] && ok "prepare_surch_volume s'exécute" || fail "prepare_surch_volume en échec (voir $W/r14-volume.log)"
grep -q 'volume create bench-surch-data' "$W/docker-args.txt" && ok "volume créé" || fail "volume non créé"
grep -q 'run --rm --pull=never --user 0:0 -v bench-surch-data:/data alpine:3 chown 65532:65532 /data' "$W/docker-args.txt" \
  && ok "chown 65532:65532 /data avant le moteur, image du bundle (--pull=never, jamais Docker Hub)" || fail "chown absent ($(grep chown "$W/docker-args.txt" 2>/dev/null))"
grep -q 'docker image inspect "$CHOWN_IMAGE"' "$B/run-b.sh" \
  && ok "préflight : image utilitaire exigée localement (analysis-b : alpine:3 tirée de Docker Hub sur B')" || fail "préflight sans contrôle de l'image utilitaire"
l_vol=$(grep -n 'prepare_surch_volume "$volume"' "$B/run-b.sh" | head -1 | cut -d: -f1)
# F10(b) : le lancement passe par surch_docker_run ; l'ordre se lit dans start_surch.
l_run=$(grep -n 'surch_docker_run "$name" "$volume" "$port" "$cpuset" "$MEM_ENGINE"' "$B/run-b.sh" | head -1 | cut -d: -f1)
[ -n "$l_vol" ] && [ -n "$l_run" ] && [ "$l_vol" -lt "$l_run" ] \
  && ok "préparation du volume avant le lancement ($l_vol < $l_run)" || fail "ordre volume/moteur ($l_vol / $l_run)"

# ---- 15. contrat de preuve : un fichier par moteur étouffé ----------------
log "cas 15 : squeeze.json n'existe pas, squeeze-<moteur>.json oui"
grep -q '^squeeze-\*\.json$\|^squeeze\.json$' "$B/expected-files-b.txt" \
  && ok "motif d'étouffement déclaré" || fail "motif d'étouffement absent du contrat"
grep -q '^squeeze\.json$' "$B/expected-files-b.txt" \
  && fail "contrat : squeeze.json (run-b.sh écrit squeeze-es.json et squeeze-surch.json)" \
  || ok "contrat sans fichier fantôme"

# ---- 16. fix3 : charge — sonde par passe, compteur du tri ordonné ----------
# Les fonctions sont EXÉCUTÉES (extraites de run-b.sh telles quelles) contre un
# pilote et un curl factices : le pilote rend le bloc `pass_probe`, le curl sert
# `_stats/request_cache` (schéma ES 8) et `/_prometheus_metrics` (compteur absent
# à 0, puis en hausse quand le pilote surch a trié).
log "cas 16 : fix3 — charge : PASS_PROBE, hits des passes mesurées, tri ordonné"
W16=$W/c16
mkdir -p "$W16/bin" "$W16/out/run"
for fn in charge cache_hits ordered_sort_snapshot ordered_sort_summary squeeze_engine \
          squeeze_replay squeeze_timeout_s squeeze_wait_ready squeeze_start_capped \
          es_docker_run surch_docker_run surch_env_args count_of restore_cap \
          transition_event transition_begin transition_end; do
  sed -n "/^$fn() {/,/^}/p" "$B/run-b.sh" >> "$W16/fns.sh"
done
cat > "$W16/bin/curl" <<'FAKE'
#!/usr/bin/env bash
S=${C16_STATE:?}
url= o= w=
while [ $# -gt 0 ]; do
  case "$1" in -o) o=$2; shift 2 ;; -w) w=$2; shift 2 ;; http*) url=$1; shift ;; *) shift ;; esac
done
case "$url" in
  # review-fix3 F10(a) : santé après redémarrage de palier, _count relu (F6).
  */_cluster/health*) printf '{"status":"green"}\n' ;;
  */_count) printf '{"count":%s}\n' "${C16_COUNT:-10000}" ;;
  */_stats/request_cache*)
    n=$(cat "$S/es-hits" 2>/dev/null || echo 10)
    printf '{"_all":{"total":{"request_cache":{"memory_size_in_bytes":1,"evictions":0,"hit_count":%s,"miss_count":9}}}}\n' "$n" ;;
  */_prometheus_metrics)
    v=$(cat "$S/ordered" 2>/dev/null || echo 0)
    body="# TYPE surch_search_cache_hit_total counter
surch_search_cache_hit_total 3"
    [ "$v" -gt 0 ] && body="$body
surch_field_sort_ordered_terms_total $v"
    if [ -n "$o" ]; then printf '%s\n' "$body" > "$o"; else printf '%s\n' "$body"; fi
    [ -n "$w" ] && printf '200' ;;
  *) exit 22 ;;
esac
exit 0
FAKE
cat > "$W16/bin/tsx" <<'FAKE'
#!/usr/bin/env bash
S=${C16_STATE:?}
out=
while [ $# -gt 0 ]; do case "$1" in --out) out=$2; shift 2 ;; *) shift ;; esac; done
# review-fix3 F3 : un palier lent (le pilote dépasse son délai → 124).
case "$out" in *squeeze-*-"${C16_SLOW_CAP:-none}".json) exec sleep 20 ;; esac
printf 'PASS_PROBE=%s CACHE_ON_ROUND=%s\n' "${PASS_PROBE:-}" "${CACHE_ON_ROUND:-}" >> "$S/tsx-env.log"
# La chauffe d'ES fait 25 hits ; les passes mesurées n'en font aucun.
n=$(cat "$S/es-hits" 2>/dev/null || echo 10); echo $((n + 25)) > "$S/es-hits"
if [ "${PASS_PROBE:-}" = surch ] && [ "${C16_FLAT:-0}" != 1 ]; then
  v=$(cat "$S/ordered" 2>/dev/null || echo 0); echo $((v + 40)) > "$S/ordered"
fi
jq -n --arg p "${PASS_PROBE:-}" --argjson err "${C16_ERRORS:-0}" '{search:{all:{errors:$err,count:100}}, link:{all:{errors:0,count:50}},
  driver_patch:(if $p == "" then {} else {pass_probe:{probe:$p, measured_request_cache_hits:0}} end)}' > "$out"
FAKE
cat > "$W16/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${C16_STATE:?}/docker.log"
# exec-rehearsal §8 : ce que le sampler lirait au moment où le conteneur est recréé.
case "$*" in "run -d --name "*) printf '%s => %s\n' "$4" "$({ tr '\n' '|' < "$OUT/transition"; } 2>/dev/null)" >> "$C16_STATE/marker-at-run.log" ;; esac
case "$*" in *OOMKilled*) printf 'false\n' ;; esac
exit 0
FAKE
chmod +x "$W16/bin/"*
c16() {
  local st=$1; shift
  mkdir -p "$st"
  env "$@" C16_STATE="$st" OUT="$st/out" W16="$W16" PATH="$W16/bin:$PATH" bash -c '
    set -Eeuo pipefail
    mkdir -p "$OUT"
    log() { printf "%s\n" "$*" >> "$OUT/log.txt"; }
    die() { log "die $*"; exit 1; }
    phase() { :; }
    run() { "$@"; }
    budget_left() { return 0; }
    phase_enabled() { return 0; }
    wait_http() { :; }
    record_caps() { printf "caps %s %s\n" "$1" "$2" >> "$C16_STATE/caps.log"; }
    surch_conditions_record() { printf "%s\n" "$1" >> "$C16_STATE/conditions.log"; }
    DRY=0 T_LOAD=60 T_SQUEEZE=60 LOAD=/dev/null DRIVER=fake.ts LOAD_CONCURRENCY=1 LINK_CONCURRENCY=1 MEM_ENGINE=4608m
    T_READY=5 SQUEEZE_MIN_TIMEOUT_S=${C16_TMO:-30} T_PACK=1 T_SNAP=1 T_RESTORE=1 S3_ON=0 EXPECT_COUNT=10000
    ES_HEAP=2304m NET=bench-net ES_NAME=bench-es SURCH_NAME=bench-surch ES_VOLUME=bench-es-data SURCH_VOLUME=bench-surch-data
    ES_PORT=19200 SURCH_PORT=17700 CPUSET_ES=0 CPUSET_SURCH=1 ES_IMAGE=es:test SURCH_IMAGE=surch:test
    ES_URL=http://127.0.0.1:19200 SURCH_URL=http://127.0.0.1:17700 SURCH_ENV=
    ORDERED_SORT_METRIC=surch_field_sort_ordered_terms_total
    SQUEEZE=${SQUEEZE_T:-4096 3584}
    . "$W16/fns.sh"
    charge http://127.0.0.1:19200 deces "$OUT/load-es.json" 3 "$OUT/es.log" es
    charge http://127.0.0.1:17700 deces "$OUT/load-surch.json" 3 "$OUT/surch.log" surch
    charge http://127.0.0.1:17702 deces_restored "$OUT/load-surch-restored.json" 3 "$OUT/restored.log" surch-restored
    squeeze_engine surch bench-surch http://127.0.0.1:17700 deces
    restore_cap bench-surch
    if [ "${C16_ES:-0}" = 1 ]; then
      squeeze_engine es bench-es http://127.0.0.1:19200 deces
      restore_cap bench-es
    fi
    ordered_sort_summary
  ' > "$st/stderr.log" 2>&1
}
c16 "$W16/nominal"
N=$W16/nominal/out
[ "$(jq -sc '[.[] | {e:.engine, h:.request_cache_hits, s:(.source | split(" ")[0])}]' "$N/cache-stats.jsonl" 2>/dev/null)" \
  = '[{"e":"es","h":0,"s":"driver-pass-probe"},{"e":"surch","h":0,"s":"driver-pass-probe"},{"e":"surch-restored","h":0,"s":"driver-pass-probe"}]' ] \
  && ok "cache : hits des passes mesurées du pilote (0), pas le delta de jambe qui compte la chauffe ($(jq -s -c '[.[].leg_delta]' "$N/cache-stats.jsonl"))" \
  || fail "cache-stats.jsonl : $(cat "$N/cache-stats.jsonl" 2>/dev/null) ($(tail -3 "$W16/nominal/stderr.log"))"
[ "$(cut -d' ' -f1 "$W16/nominal/tsx-env.log" | tr '\n' ' ')" = "PASS_PROBE=es PASS_PROBE=surch PASS_PROBE=surch PASS_PROBE=surch PASS_PROBE=surch " ] \
  && ok "PASS_PROBE=es pour ES, surch pour surch, l'index restauré et chaque palier" \
  || fail "PASS_PROBE : $(tr '\n' '|' < "$W16/nominal/tsx-env.log")"
jq -e '.measured_legs_grew == true and ([.legs[] | select(.leg == "surch-load") | [.before, .after, .grew]][0] == [0, 40, true])
       and ([.legs[] | .leg] | index("surch-restored-load") != null) and ([.legs[] | .leg] | index("surch-squeeze-4096") != null)
       and ([.legs[] | .leg] | any(startswith("es")) | not)' "$N/ordered-sort.json" >/dev/null 2>&1 \
  && ok "ordered-sort.json : surch-load 0 → 40, restauré et paliers relevés, aucune jambe ES" \
  || fail "ordered-sort.json : $(jq -c '.' "$N/ordered-sort.json" 2>/dev/null | head -c 400)"
[ "$(jq -s '[.[] | select(.leg == "surch-load" and .moment == "before")][0] | [.present, .value, .http_status] | @csv' "$N/ordered-sort.jsonl" 2>/dev/null)" = '"false,0,200"' ] \
  && ok "compteur absent avant le premier tri : lu 0 parce que HTTP 200" || fail "lecture à vide : $(head -1 "$N/ordered-sort.jsonl")"
c16 "$W16/flat" C16_FLAT=1
jq -e '.measured_legs_grew == false' "$W16/flat/out/ordered-sort.json" >/dev/null 2>&1 \
  && ok "tri retombé (compteur plat) : measured_legs_grew = false" \
  || fail "flat : $(jq -c '{measured_legs_grew}' "$W16/flat/out/ordered-sort.json" 2>/dev/null)"

# W1-07 : la jambe de charge au cap de service a des erreurs → aucune descente.
c16 "$W16/serve-fail" C16_ERRORS=3
jq -e '.floor_mib == null and (.steps | length) == 1 and .steps[0].from == "load-leg" and .stopped_by == "serve_cap_fail"' "$W16/serve-fail/out/squeeze-surch.json" >/dev/null 2>&1 \
  && ! grep -q '^run -d' "$W16/serve-fail/docker.log" 2>/dev/null \
  && ok "cap de service en échec : pas de descente, plancher null (jamais un palier plus bas)" \
  || fail "serve-fail : $(jq -c '.' "$W16/serve-fail/out/squeeze-surch.json" 2>/dev/null) / $(grep -c update "$W16/serve-fail/docker.log" 2>/dev/null)"
jq -e '.schema == "campaign-v1/squeeze" and .floor_mib == 3584 and ([.steps[].cap_mib] == [4608, 4096, 3584])
       and .stopped_by == "grid_end" and ([.steps[1:][] | .count] == [10000, 10000])' "$N/squeeze-surch.json" >/dev/null 2>&1 \
  && ok "étranglement nominal : plancher = dernier palier tenu (3584), _count relu à chaque palier, stopped_by grid_end" \
  || fail "squeeze nominal : $(jq -c '{floor_mib, stopped_by, m:[.steps[] | [.cap_mib, .status, .count]]}' "$N/squeeze-surch.json" 2>/dev/null)"
# review-fix3 F10(a) : plus de `docker update` ; un redémarrage par palier.
! grep -q 'update --memory' "$N/../docker.log" \
  && [ "$(grep -c '^run -d --name bench-surch ' "$N/../docker.log")" = 3 ] \
  && grep -q '^run -d --name bench-surch .*--memory 4096m --memory-swap 4096m' "$N/../docker.log" \
  && grep -q '^run -d --name bench-surch .*--memory 3584m --memory-swap 3584m' "$N/../docker.log" \
  && tail -1 <(grep '^run -d --name bench-surch ' "$N/../docker.log") | grep -q -- '--memory 4608m' \
  && ok "un redémarrage par palier (4096, 3584) puis relance au cap de service 4608 MiB, aucun docker update" \
  || fail "redémarrages : $(grep -E '^(run -d|update)' "$N/../docker.log" | cut -c1-90 | tr '\n' '|')"
grep '^run -d --name bench-surch ' "$N/../docker.log" | grep -q 'SURCH_FLUSH_BUDGET_BYTES=268435456' \
  && ok "paliers surch : env validé complet (budgets compris)" || fail "palier surch sans budgets"
c16 "$W16/es" C16_ES=1
E=$W16/es
grep -q '^run -d --name bench-es .*--memory 4096m .*ES_JAVA_OPTS=-Xms2048m -Xmx2048m' "$E/docker.log" \
  && grep -q '^run -d --name bench-es .*--memory 3584m .*ES_JAVA_OPTS=-Xms1792m -Xmx1792m' "$E/docker.log" \
  && tail -1 <(grep '^run -d --name bench-es ' "$E/docker.log") | grep -q -- '--memory 4608m .*-Xms2304m -Xmx2304m' \
  && ok "ES : tas = cap/2 à chaque palier (2048m à 4096, 1792m à 3584), service rendu à 2304m" \
  || fail "tas ES : $(grep '^run -d --name bench-es' "$E/docker.log" | grep -o 'memory [0-9]*m\|Xmx[0-9]*m' | tr '\n' ' ')"
jq -e '[.steps[].heap_mib] == [2304, 2048, 1792]' "$E/out/squeeze-es.json" >/dev/null 2>&1 \
  && ok "squeeze-es.json : heap_mib inscrit par palier" || fail "heap_mib : $(jq -c '[.steps[].heap_mib]' "$E/out/squeeze-es.json" 2>/dev/null)"
c16 "$W16/slow" C16_SLOW_CAP=3584 C16_TMO=2
jq -e '.stopped_by == "slow" and .floor_mib == 4096 and .steps[-1].status == "slow" and .steps[-1].cap_mib == 3584' "$W16/slow/out/squeeze-surch.json" >/dev/null 2>&1 \
  && ok "palier lent (délai du pilote dépassé) : slow, descente arrêtée, plancher 4096 (F3)" \
  || fail "slow : $(jq -c '{stopped_by, floor_mib, s:[.steps[] | [.cap_mib, .status]]}' "$W16/slow/out/squeeze-surch.json" 2>/dev/null)"
c16 "$W16/invalid" C16_COUNT=0
jq -e '.stopped_by == "invalid" and .steps[1].status == "invalid" and .steps[1].count == 0 and (.steps | length) == 2' "$W16/invalid/out/squeeze-surch.json" >/dev/null 2>&1 \
  && ok "_count 0 après redémarrage : palier invalid, descente arrêtée (F6)" \
  || fail "invalid : $(jq -c '{stopped_by, s:[.steps[] | [.cap_mib, .status, .count]]}' "$W16/invalid/out/squeeze-surch.json" 2>/dev/null)"
# exec-rehearsal §8 : chaque palier est une fenêtre déclarée (squeeze), chaque
# recréation du conteneur aussi (restart), jusqu'à la réponse ; le marqueur lu
# par le sampler nomme le conteneur pendant sa recréation et disparaît après.
T16=$N/transitions.ndjson
[ "$(jq -sc '[.[] | [.event, .kind, .container]]' "$T16" 2>/dev/null)" = '[["begin","squeeze","bench-surch"],["begin","restart","bench-surch"],["end","restart","bench-surch"],["end","squeeze","bench-surch"],["begin","squeeze","bench-surch"],["begin","restart","bench-surch"],["end","restart","bench-surch"],["end","squeeze","bench-surch"],["begin","restart","bench-surch"],["end","restart","bench-surch"]]' ] \
  && jq -se '[.[] | select(.event == "begin" and .kind == "squeeze") | .label] == ["squeeze-surch-4096", "squeeze-surch-3584"]' "$T16" >/dev/null \
  && ok "transitions.ndjson : paliers 4096 et 3584 (squeeze ⊃ restart), puis relance au cap de service (restart)" \
  || fail "transitions.ndjson : $(jq -sc '[.[] | [.event, .kind, .label]]' "$T16" 2>/dev/null)"
[ "$(tr '\n' ';' < "$W16/nominal/marker-at-run.log" 2>/dev/null)" = 'bench-surch => bench-surch restart|;bench-surch => bench-surch restart|;bench-surch => bench-surch restart|;' ] \
  && [ ! -e "$N/transition" ] \
  && ok "marqueur du sampler : « bench-surch restart » pendant chaque recréation, absent ensuite" \
  || fail "marqueur : $(tr '\n' ';' < "$W16/nominal/marker-at-run.log" 2>/dev/null) ; reste $(cat "$N/transition" 2>/dev/null)"
jq -se '[.[] | select(.event == "end")] | length == 3' "$W16/invalid/out/transitions.ndjson" >/dev/null 2>&1 \
  && [ ! -e "$W16/invalid/out/transition" ] \
  && ok "palier invalide (_count 0) : fenêtres fermées avant l'arrêt de la descente" \
  || fail "invalid : $(jq -sc '[.[] | [.event, .kind]]' "$W16/invalid/out/transitions.ndjson" 2>/dev/null)"
grep -q '^SQUEEZE=${SQUEEZE:-4096 3584 3072 2560 2048 1536 1024}$' "$B/run-b.sh" \
  && ok "échelle par défaut 4096 → 1024 (celle de run-a.sh et de criteres.json)" || fail "échelle par défaut de run-b.sh"

# ---- 17. fix3 : W1-02 — un `die` emballe en PARTIAL ; W1-06 — marqueur périmé --
# Exécution RÉELLE de run-b.sh : le préflight meurt (mapping absent). Avant fix3,
# `die` sortait nu : aucune archive, aucun marqueur. Un DONE.json laissé par une
# exécution précédente ne doit pas survivre. docker factice : rien ne tourne.
log "cas 17 : fix3 — die en préflight → PARTIAL ; DONE.json périmé retiré ; bascules retirées"
W17=$W/c17
mkdir -p "$W17/bin" "$W17/in" "$W17/run" "$W17/out/pack"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s/docker.log"\nexit 1\n' "$W17" > "$W17/bin/docker"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s/poweroff.log"\nexit 0\n' "$W17" > "$W17/bin/systemctl"
chmod +x "$W17/bin/"*
printf '{"marker":"DONE","runId":"exécution-précédente"}\n' > "$W17/out/pack/DONE.json"
env -i HOME="$W17" PATH="$W17/bin:$PATH" BENCH_IN="$W17/in" BENCH_OUT="$W17/out" BENCH_RUN="$W17/run" \
  SURCH_FUZZY_UNION=1 SURCH_ORDERED_SORT=0 SURCH_FUZZY_UNION_MAX_TOTAL_BYTES=9 \
  timeout 300 bash "$B/run-b.sh" --no-poweroff --no-push > "$W17/console.log" 2>&1
rc=$?
[ "$rc" -ne 0 ] && ok "run-b.sh sort en $rc (préflight en échec)" || fail "run-b.sh sort en 0 malgré un préflight en échec"
p=$(ls "$W17/out/pack/"*.tar.zst 2>/dev/null | head -1)
[ -s "$W17/out/pack/PARTIAL.json" ] && [ -n "$p" ] \
  && ok "die → archive + PARTIAL.json (W1-02 : une seule sortie, par le trap EXIT)" \
  || fail "die sans emballage : $(ls "$W17/out/pack" 2>/dev/null | tr '\n' ' ') ($(tail -3 "$W17/console.log"))"
case "$(jq -r '.reason' "$W17/out/pack/PARTIAL.json" 2>/dev/null)" in
  *mapping\ absent*|*outils\ manquants*) ok "PARTIAL dit la cause : $(jq -r '.reason' "$W17/out/pack/PARTIAL.json")" ;;
  *) fail "raison du PARTIAL : $(jq -r '.reason' "$W17/out/pack/PARTIAL.json" 2>/dev/null)" ;;
esac
[ ! -e "$W17/out/pack/DONE.json" ] && ok "DONE.json d'une exécution précédente retiré (W1-06)" \
  || fail "DONE.json périmé toujours là, à côté d'un PARTIAL"
[ ! -e "$W17/poweroff.log" ] && ok "--no-poweroff respecté sur le chemin d'échec" || fail "extinction demandée malgré --no-poweroff"
grep -q "retirée(s) de l'environnement (défauts exigés) : SURCH_FUZZY_UNION SURCH_FUZZY_UNION_MAX_TOTAL_BYTES SURCH_ORDERED_SORT" "$W17/console.log" \
  && ok "bascules surch retirées de l'environnement du runner, journalisées (noms seuls)" \
  || fail "retrait des bascules : $(grep -i 'bascule\|retirée' "$W17/console.log" | head -2)"
grep -q 'surch toggles: SURCH_FUZZY_UNION/SURCH_ORDERED_SORT unset' "$W17/out/versions.txt" 2>/dev/null \
  && ok "versions.txt : bascules non posées" || fail "versions.txt sans la ligne des bascules"
jq -e '.toggles.stripped_from_runner_env == ["SURCH_FUZZY_UNION","SURCH_FUZZY_UNION_MAX_TOTAL_BYTES","SURCH_ORDERED_SORT"]' "$W17/out/surch-image.json" >/dev/null 2>&1 \
  && ok "surch-image.json écrit même sur le chemin d'échec" || fail "surch-image.json : $(head -c 300 "$W17/out/surch-image.json" 2>/dev/null)"

# ---- 18. fix3 : W1-06 — snapshot nommé par exécution ------------------------
log "cas 18 : fix3 — nom de snapshot et base_path propres à l'exécution"
W18=$W/c18
mkdir -p "$W18/bin" "$W18/out" "$W18/run"
sed -n '/^s3_repo_body() {/,/^}/p; /^snapshot_surch() {/,/^}/p' "$B/run-b.sh" > "$W18/fns.sh"
cat > "$W18/bin/curl" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${C18_LOG:?}"
for a in "$@"; do case "$a" in @*) cat "${a#@}" >> "${C18_LOG}.bodies" ;; esac; done
case "$*" in *"/_snapshot/campaigndepot/snap-"*"wait_for_completion"*) printf '{"snapshot":{"state":"SUCCESS"}}\n' ;;
             *"/_snapshot/campaigndepot/snap-"*) printf '{"snapshots":[{"stats":{"total":{"size_in_bytes":42}}}]}\n' ;; esac
exit 0
FAKE
chmod +x "$W18/bin/curl"
run18() {
  local log=$1
  C18_LOG=$log PATH="$W18/bin:$PATH" OUT="$W18/out" RUN="$W18/run" W18="$W18" bash -c '
    set -Eeuo pipefail
    log() { :; }; die() { exit 1; }; phase() { :; }; now_ms() { date +%s%3N; }
    S3_ON=1 DRY=0 T_SNAP=60 S3_BUCKET=b S3_ENDPOINT=http://s3.invalid S3_REGION=r INDEX=deces SURCH_URL=http://127.0.0.1:17700
    RUN_ID=$(date -u +%Y%m%dT%H%M%S%NZ)-b
    S3_SNAP_PATH=snap/b-$RUN_ID SNAP_NAME=snap-$RUN_ID
    . "$W18/fns.sh"
    snapshot_surch
  '
}
run18 "$W18/curl-1.log"; run18 "$W18/curl-2.log"
n1=$(grep -o 'campaigndepot/snap-[^?" ]*' "$W18/curl-1.log" | head -1)
n2=$(grep -o 'campaigndepot/snap-[^?" ]*' "$W18/curl-2.log" | head -1)
[ -n "$n1" ] && [ -n "$n2" ] && [ "$n1" != "$n2" ] \
  && ok "deux exécutions, deux noms de snapshot ($n1 / $n2)" || fail "noms de snapshot : « $n1 » / « $n2 »"
[ "$(grep -o '"base_path":"[^"]*"' "$W18/curl-1.log.bodies" | sort -u | wc -l)" = 1 ] \
  && grep -q '"base_path":"snap/b-' "$W18/curl-1.log.bodies" \
  && ok "base_path propre à l'exécution ($(grep -o '"base_path":"[^"]*"' "$W18/curl-1.log.bodies" | head -1))" \
  || fail "base_path : $(cat "$W18/curl-1.log.bodies" 2>/dev/null)"
grep -q '^RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-b}$' "$B/run-b.sh" && grep -q 'campaigndepot/$SNAP_NAME/_restore' "$B/run-b.sh" \
  && ok "la restauration relit le même nom" || fail "restauration : nom de snapshot non aligné"

# ---- analysis-b : syntaxe jq 1.7 (VM) et non 1.8 (station) -----------------
# `wall_s: (x) / 10` passe en jq 1.8.1 et sort en 3 en jq 1.7.1 : le relevé du
# snapshot de B' est mort là (run-b.sh:1128, même forme à la restauration).
log "cas jq 1.7 : valeurs d'objet entre parenthèses (snapshot, restauration)"
if grep -nE '[a-z_]+:[[:space:]]*\(.*\)[[:space:]]*[-+*/][[:space:]]*[0-9]+[[:space:]]*[,}]' "$B/run-b.sh" > "$W/jq18.txt"; then
  fail "forme jq 1.8 seule encore présente : $(head -2 "$W/jq18.txt" | cut -c1-120)"
else
  ok "aucune valeur d'objet « (…) / 10 » hors parenthèses dans run-b.sh"
fi
grep -q 'wall_s:((($ms / 1000) \* 10 | round) / 10)' "$B/run-b.sh" \
  && grep -q 'wall_s:((($wall_ms/1000)\*10|round)/10), first_query_ms:$first_ms, total_s:((($total_ms/1000)\*10|round)/10)' "$B/run-b.sh" \
  && ok "snapshot-timing.json et restore-timing.json : formes jq 1.7 (valeurs parenthésées)" \
  || fail "formes jq 1.7 absentes de snapshot_surch/restore_surch"
# Exécution réelle du filtre corrigé (jq de la station) : même sortie qu'attendue.
jq -nc --argjson ms 180812 '{wall_s:((($ms / 1000) * 10 | round) / 10), snapshot_ms:$ms}' 2>/dev/null | grep -q '"wall_s":180.8' \
  && ok "filtre corrigé : wall_s 180.8 pour 180 812 ms" || fail "filtre corrigé : sortie inattendue"

# ---- cas L2 (exec-rehearsal) : liste des fichiers attendus absente ----------
# Sur la VM B, la liste n'était pas dans le bundle : la redirection échouait et
# missing_expected rendait 0, donc DONE sans contrôle. Elle doit rendre un manque.
log "cas L2 : liste expected-files-b.txt absente = manque, jamais 0"
W19=$W/case19
rm -rf "$W19"; mkdir -p "$W19/scripts" "$W19/out"
fn19=$(sed -n '/^missing_expected() {/,/^}/p' "$B/run-b.sh")
m19=$(bash -c 'log() { printf "%s\n" "$*" >&2; }; B=$1; OUT=$2; '"$fn19"'; missing_expected | tail -1' _ "$W19/scripts" "$W19/out" 2> "$W19/err")
[ "$m19" = 1 ] && grep -q 'liste des fichiers attendus absente' "$W19/err" \
  && ok "liste absente : 1 manque compté et dit (PARTIAL), plus jamais 0" || fail "liste absente : « $m19 » ($(cat "$W19/err"))"
printf 'a.json\nb-*.json\n' > "$W19/scripts/expected-files-b.txt"; : > "$W19/out/a.json"
m19=$(bash -c 'log() { :; }; B=$1; OUT=$2; '"$fn19"'; missing_expected | tail -1' _ "$W19/scripts" "$W19/out")
[ "$m19" = 1 ] && ok "liste présente : seul le motif absent compte (b-*.json)" || fail "liste présente : « $m19 »"
: > "$W19/out/b-10k.json"
m19=$(bash -c 'log() { :; }; B=$1; OUT=$2; '"$fn19"'; missing_expected | tail -1' _ "$W19/scripts" "$W19/out")
[ "$m19" = 0 ] && ok "liste présente et sorties complètes : 0" || fail "complet : « $m19 »"

# ---- cas L2 (exec-rehearsal) : oracle complet avec divergences -------------
# b1_oracle sort en 1 après avoir TOUT joué (4 divergences d'ex aequo à 10 k) :
# ce n'est pas un oracle interrompu. Départage par oracle-ties.mjs, pas de
# relance, pas d'oracle-aborted.json. Un oracle muet reste, lui, classé T.
log "cas L2 : oracle complet avec divergences → oracle-ties.mjs, pas d'oracle-aborted"
W20=$W/case20
rm -rf "$W20"; mkdir -p "$W20/b" "$W20/out"
fn20=$(sed -n '/^oracle_complet() {/,/^}/p;/^oracle_departage() {/,/^}/p;/^oracle_run() {/,/^}/p' "$B/run-b.sh")
cat > "$W20/oracle-divergent" <<'STUB'
#!/usr/bin/env bash
out=; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done
printf 'appel\n' >> "$(dirname "$out")/../oracle.calls"
printf '{"schema":"surch.bench.b1_oracle.v1","total_requests":17,"skipped_count":0,"divergence_count":2,"divergences":[{"request_name":"q_last_name_only","axis":"hits.hits[*]._id","surch_value":["b","a"],"es_value":["a","b"]},{"request_name":"adv_last_page2","axis":"hits.hits[*]._id","surch_value":["y"],"es_value":["x"]}]}\n' > "$out"
exit 1
STUB
cat > "$W20/oracle-muet" <<'STUB'
#!/usr/bin/env bash
out=; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done
printf 'appel\n' >> "$(dirname "$out")/../oracle.calls"
exit 124
STUB
cat > "$W20/b/oracle-ties.mjs" <<'STUB'
import { writeFileSync, appendFileSync } from 'node:fs';
const a = process.argv.slice(2); const v = (n) => a[a.indexOf(n) + 1];
appendFileSync(new URL('../ties.calls', import.meta.url), a.join(' ') + '\n');
writeFileSync(v('--out'), JSON.stringify({ schema: 'campaign-v1/oracle-ties', ok: true, exaquo: 3, requetes: [{ request: 'q_last_name_only', ok: true }, { request: 'adv_last_page2', ok: true }] }));
STUB
chmod 755 "$W20/oracle-divergent" "$W20/oracle-muet"
run20() {
  rm -rf "$W20/out" "$W20/oracle.calls" "$W20/ties.calls" "$W20/warm.calls"; mkdir -p "$W20/out"
  bash -c 'log() { printf "%s\n" "$*" >> "$OUT/../log"; }; oracle_attestation() { return 0; }
    warm_up() { printf "%s\n" "$1" >> "$OUT/../warm.calls"; }
    DRY=0; B=$1; OUT=$2; ORACLE=$3; SCALE_LABEL=10k; T_PARITY=60; ES_URL=http://es; SURCH_URL=http://surch
    MAPPING=m; SLICE=s; REPLAY_FIXTURE=r.json; INDEX=deces; '"$fn20"'; oracle_run; echo "rc=$?" >> "$OUT/../log"' _ "$W20/b" "$W20/out" "$1"
}
run20 "$W20/oracle-divergent"
[ "$(grep -c . "$W20/oracle.calls")" = 1 ] && [ ! -e "$W20/warm.calls" ] \
  && ok "oracle complet à divergences : un seul essai, aucune relance ni chauffe" || fail "oracle complet : $(grep -c . "$W20/oracle.calls") appel(s), chauffe $( [ -e "$W20/warm.calls" ] && echo oui || echo non)"
[ ! -e "$W20/out/oracle-aborted.json" ] && ok "pas d'oracle-aborted.json (ce n'est pas un oracle interrompu)" || fail "oracle-aborted.json écrit à tort"
[ -s "$W20/out/oracle-ties.json" ] && grep -q -- '--oracle .*oracle-10k.json --replay r.json --es-url http://es --surch-url http://surch' "$W20/ties.calls" \
  && ok "oracle-ties.mjs appelé sur oracle-10k.json, oracle-ties.json écrit (C2 à ex aequo près)" || fail "départage absent : $(cat "$W20/ties.calls" 2>/dev/null)"
run20 "$W20/oracle-muet"
[ "$(grep -c . "$W20/oracle.calls")" = 2 ] && [ -s "$W20/warm.calls" ] && [ -s "$W20/out/oracle-aborted.json" ] && [ ! -e "$W20/ties.calls" ] \
  && ok "oracle muet : deux essais, chauffe, oracle-aborted.json (classe T), aucun départage" || fail "oracle muet : appels $(grep -c . "$W20/oracle.calls" 2>/dev/null)"
# stack.sh sans bit d'exécution (bundle) : ext_up le lance quand même (par bash).
fnx=$(sed -n '/^ext_up() {/,/^}/p;/^ext_down() {/,/^}/p' "$B/run-b.sh")
mkdir -p "$W20/eb"; printf 'printf "%%s\\n" "$*" >> "$(dirname "$0")/stack.calls"\n' > "$W20/eb/stack.sh"; chmod 644 "$W20/eb/stack.sh"
bash -c 'run() { "$@"; }; ENGINE_BENCH=$1; NET=bench-net; '"$fnx"'; ext_up es es deces && ext_down es' _ "$W20/eb"
[ "$(cat "$W20/eb/stack.calls" 2>/dev/null | tr '\n' '|')" = "ext-up es es bench-net deces|ext-down es|" ] \
  && ok "stack.sh en 644 (bundle) : ext-up/ext-down passent par bash" || fail "stack.sh 644 : $(cat "$W20/eb/stack.calls" 2>/dev/null)"

# ---- cas L2 (exec-rehearsal) : sortie anormale = sampler arrêté avant l'emballage
log "cas L2 : on_exit arrête le sampler avant finalize"
W21=$W/case21
rm -rf "$W21"; mkdir -p "$W21/out/run"
fn21=$(sed -n '/^stop_sampler() {/,/^}/p;/^on_exit() {/,/^}/p' "$B/run-b.sh")
bash -c 'log() { :; }; cleanup() { :; }
  finalize() { if kill -0 "$1_pid" 2>/dev/null; then :; fi; printf "%s\n" "${SAMPLER_PID:-vide}" > "$OUT/../finalize-vit"; }
  OUT=$1; FINALIZED=0; CHECK_EXPECTED=0
  sleep 300 & SAMPLER_PID=$!; printf "%s\n" "$SAMPLER_PID" > "$OUT/../sampler-pid"
  '"$fn21"'
  trap on_exit EXIT
  false' _ "$W21/out" > /dev/null 2>&1
p21=$(cat "$W21/sampler-pid" 2>/dev/null)
{ [ -n "$p21" ] && ! kill -0 "$p21" 2>/dev/null; } && [ "$(cat "$W21/finalize-vit" 2>/dev/null)" = vide ] && [ -e "$W21/out/run/stop" ] \
  && ok "sortie anormale : sampler arrêté (marqueur stop puis kill) AVANT finalize" \
  || { fail "sampler encore vivant ou arrêté après finalize (pid $p21, vu par finalize : $(cat "$W21/finalize-vit" 2>/dev/null))"; kill "$p21" 2>/dev/null || true; }

# ---- cas L2 (exec-rehearsal) : l'index restauré s'appelle `deces` -----------
# deces-backend interroge `deces` en dur pour /search : la pile restaurée doit
# trouver ce nom sur bench-surch-restored.
log "cas L2 : index restauré nommé deces, corps de _restore sans renommage"
vars22=$(grep -E '^(INDEX|RESTORED)=' "$B/run-b.sh")
fn22=$(sed -n '/^restore_body() {/,/^}/p' "$B/run-b.sh")
r22=$(env -u INDEX -u RESTORED bash -c "$vars22"'; printf "%s" "$RESTORED"')
b22=$(env -u INDEX -u RESTORED bash -c "$vars22; $fn22"'; restore_body')
[ "$r22" = deces ] && ok "RESTORED par défaut = deces (l'index que deces-backend interroge)" || fail "RESTORED par défaut : '$r22'"
printf '%s' "$b22" | jq -e '.indices == "deces" and (has("rename_pattern") | not) and .index_settings["index.number_of_replicas"] == 0' >/dev/null \
  && ok "corps de _restore : deces, sans renommage" || fail "corps : $b22"
b22b=$(RESTORED=autre bash -c "INDEX=deces; $fn22"'; restore_body')
printf '%s' "$b22b" | jq -e '.rename_pattern == "^deces$" and .rename_replacement == "autre"' >/dev/null \
  && ok "RESTORED explicite différent : renommage conservé" || fail "corps renommé : $b22b"

# ---- cas §8 (exec-rehearsal) : redémarrage, arrêt, démarrage = transitions déclarées
# L2 attempt 7 : un échantillon pris pendant `docker restart bench-surch`
# (surch-load) a lu le cpuset "0". Les fonctions du runner sont EXÉCUTÉES :
# le marqueur que lit le sampler doit nommer le conteneur PENDANT la commande
# docker et l'attente de réponse, puis disparaître ; chaque fenêtre est fermée.
log "cas §8 : restart_engine, stop_engine, start_surch déclarent leurs transitions"
W23=$W/case23
rm -rf "$W23"; mkdir -p "$W23/out" "$W23/bin"
cat > "$W23/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s => %s\n' "$1" "$({ tr '\n' '|' < "$OUT/transition"; } 2>/dev/null)" >> "$OUT/../docker-marker.log"
exit 0
FAKE
chmod +x "$W23/bin/docker"
fn23=$(for fn in transition_event transition_begin transition_end restart_engine stop_engine start_surch surch_docker_run; do sed -n "/^$fn() {/,/^}/p" "$B/run-b.sh"; done)
OUT="$W23/out" PATH="$W23/bin:$PATH" bash -c 'set -Eeuo pipefail
  log() { :; }; run() { "$@"; }; phase() { printf "%s\n" "$1" > "$OUT/phase"; }
  record_caps() { :; }; record_env_names() { :; }; surch_conditions_record() { :; }; prepare_surch_volume() { :; }
  surch_env_args() { SURCH_RUN_ENV=(); }
  wait_http() { printf "wait => %s\n" "$({ tr "\n" "|" < "$OUT/transition"; } 2>/dev/null)" >> "$OUT/../docker-marker.log"; }
  DRY=0 RESTORED_NAME=bench-surch-restored NET=bench-net SURCH_IMAGE=surch:test MEM_ENGINE=4608m
  : > "$OUT/transitions.ndjson"; printf "surch-load\n" > "$OUT/phase"
  '"$fn23"'
  stop_engine bench-es
  restart_engine bench-surch http://127.0.0.1:17700
  start_surch bench-surch-restored bench-surch-restored-data 17702 31' > "$W23/console.log" 2>&1
rc23=$?
[ "$rc23" = 0 ] && [ "$(tr '\n' ';' < "$W23/docker-marker.log" 2>/dev/null)" = 'stop => bench-es stop|;restart => bench-surch restart|;wait => bench-surch restart|;rm => bench-surch-restored start|;rm => bench-surch-restored start|;run => bench-surch-restored start|;wait => bench-surch-restored start|;' ] \
  && ok "marqueur du sampler pendant docker stop / restart / run et l'attente de réponse, pour le seul conteneur visé" \
  || fail "marqueur (rc $rc23) : $(tr '\n' ';' < "$W23/docker-marker.log" 2>/dev/null) $(tail -2 "$W23/console.log")"
[ "$(jq -sc '[.[] | [.event, .kind, .container, .phase]]' "$W23/out/transitions.ndjson" 2>/dev/null)" = '[["begin","stop","bench-es","surch-load"],["end","stop","bench-es","surch-load"],["begin","restart","bench-surch","surch-load"],["end","restart","bench-surch","surch-load"],["begin","start","bench-surch-restored","restored-start"],["end","start","bench-surch-restored","restored-start"]]' ] \
  && [ ! -e "$W23/out/transition" ] \
  && jq -se 'all(.[]; .t | test("^[0-9-]{10}T[0-9:]{8}\\.[0-9]{3}Z$"))' "$W23/out/transitions.ndjson" >/dev/null \
  && ok "transitions.ndjson : begin/end appariés, horodatés à la ms, avec la phase ; marqueur retiré" \
  || fail "transitions.ndjson : $(jq -sc '.' "$W23/out/transitions.ndjson" 2>/dev/null | head -c 600)"

# ---- bilan -----------------------------------------------------------------
if [ "$RC" -eq 0 ]; then log "recette : tout vert"; else log "recette : ECHECS"; fi
exit "$RC"
