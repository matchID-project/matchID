#!/usr/bin/env bash
# pack.test.sh — recette de pack.sh après la revue globale R5 et R6.
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B4) et revue
# R5 (un hit de scan ne doit pas coûter la campagne) et R6 (scan par valeurs,
# `ACCESS_KEY_ID` inclus).
#
#   ./pack.test.sh
#
# Trois cas, sans bucket ni root :
#   1. sorties propres                → DONE.json, evidence_complete=true ;
#   2. nom de secret (`AWS_ACCESS_KEY_ID=…`) → fichier mis en quarantaine,
#      archive écrite, PARTIAL.json de raison `secret-scan`, fichier ABSENT de
#      l'archive ;
#   3. valeur nue (sans nom de variable), lue dans le secret S3 → même
#      traitement par la couche « valeurs » ;
#   4. rien à signaler mais `--partial` → PARTIAL d'une autre raison.
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/.
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-pack}
FIXTURE_SECRET='SCWFAKEKEYVALUE0123456789'
RC=0
log() { printf '[pack.test] %s\n' "$*"; }
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }

rm -rf "$W"
mkdir -p "$W"

# Secret S3 factice, hors des sorties (comme sur la VM).
printf 'BENCH_S3_ACCESS_KEY=%s\nBENCH_S3_SECRET_KEY=SURCHFAKESECRET9876543210\nBENCH_S3_BUCKET=bucket-de-test\n' \
  "$FIXTURE_SECRET" > "$W/s3.env"

remise_a_zero() {
  NAME=$1
  OUT=$W/$NAME/out
  RUN=$W/$NAME/run
  QUAR=$W/$NAME/quarantine
  rm -rf "$W/$NAME"
  mkdir -p "$OUT/run" "$RUN" "$QUAR"
  printf '{"count":10000}\n' > "$OUT/fair-ab-es.json"
  printf 'es-load\n' > "$OUT/phase"
  printf '{"t":"2026-12-06T10:00:00Z","phase":"es-load"}\n' > "$OUT/phases.ndjson"
  printf '{"kind":"host","t":"2026-12-06T10:00:00Z","steal_ticks":1,"steal_pct":0,"mem_available_kib":1,"swap_used_kib":0,"swap_free_kib":0}\n' \
    > "$OUT/sampler.ndjson"
}

lancer() {
  BENCH_OUT=$OUT BENCH_RUN=$RUN BENCH_QUARANTINE=$QUAR S3_ENV_FILE=$W/s3.env \
    "$B/pack.sh" --role a --no-push "$@" > "$W/last.log" 2>&1
}

# ---- cas 1 : sorties propres ----------------------------------------------
log "cas 1 : sorties propres"
remise_a_zero propre
lancer
[ $? -eq 0 ] && ok "pack.sh sort en 0" || fail "pack.sh sort en $? (voir $W/last.log)"
[ -s "$OUT/pack/DONE.json" ] && ok "DONE.json écrit" || fail "DONE.json absent"
jq -e '.evidence_complete == true' "$OUT/pack/DONE.json" >/dev/null 2>&1 \
  && ok "evidence_complete=true" || fail "evidence_complete absent du marqueur"
[ -e "$OUT/pack/PARTIAL.json" ] && fail "PARTIAL.json écrit sur des sorties propres" || ok "aucun PARTIAL"
TAR=$(ls "$OUT"/pack/*.tar.zst 2>/dev/null | head -1)
[ -s "$TAR" ] && ok "archive écrite" || fail "archive absente"

# ---- cas 2 : nom de secret dans un journal --------------------------------
log "cas 2 : AWS_ACCESS_KEY_ID dans un journal"
remise_a_zero nom
printf 'warning: AWS_ACCESS_KEY_ID=SCWABC123456789 used\n' > "$OUT/dump.log"
lancer
[ $? -eq 0 ] && ok "l'archive part quand même (exit 0)" || fail "pack.sh sort en $? — la campagne serait perdue"
[ -e "$OUT/pack/DONE.json" ] && fail "DONE.json écrit malgré un secret" || ok "pas de DONE"
[ -s "$OUT/pack/PARTIAL.json" ] && ok "PARTIAL.json écrit" || fail "PARTIAL.json absent"
jq -e '.evidence_complete == false' "$OUT/pack/PARTIAL.json" >/dev/null 2>&1 \
  && ok "evidence_complete=false" || fail "evidence_complete vrai malgré le scan"
jq -r '.reason' "$OUT/pack/PARTIAL.json" | grep -q 'secret-scan' \
  && ok "raison secret-scan inscrite" || fail "raison : $(jq -r '.reason' "$OUT/pack/PARTIAL.json")"
[ -e "$OUT/dump.log" ] && fail "le fichier fautif est resté dans les sorties" || ok "fichier déplacé hors de \$OUT"
[ -s "$QUAR/dump.log" ] && ok "fichier en quarantaine" || fail "fichier absent de la quarantaine"
jq -e '.count == 1 and (.files[0].path == "dump.log")' "$OUT/secret-scan.json" >/dev/null 2>&1 \
  && ok "secret-scan.json liste le fichier et son compte" || fail "secret-scan.json : $(cat "$OUT/secret-scan.json" 2>/dev/null)"
TAR=$(ls "$OUT"/pack/*.tar.zst 2>/dev/null | head -1)
if [ -s "$TAR" ]; then
  ok "archive écrite"
  if tar -tf "$TAR" | grep -q 'dump.log'; then fail "le secret est dans l'archive"; else ok "secret absent de l'archive"; fi
  tar -tf "$TAR" | grep -q 'secret-scan.json' && ok "secret-scan.json emballé (preuve du scan)" || fail "preuve du scan non emballée"
else
  fail "archive absente"
fi
grep -q 'valeur\|motif de noms' "$OUT/secret-scan.json" && ok "couche du scan inscrite" || fail "couche absente"

# ---- cas 3 : valeur nue, sans nom de variable -----------------------------
log "cas 3 : valeur nue lue dans le secret S3"
remise_a_zero valeur
printf 'note: signed with %s\n' "$FIXTURE_SECRET" > "$OUT/note.txt"
lancer
[ -e "$OUT/note.txt" ] && fail "valeur nue non détectée" || ok "valeur nue détectée et mise en quarantaine"
[ -s "$QUAR/note.txt" ] && ok "fichier en quarantaine" || fail "fichier absent de la quarantaine"
jq -r '.files[0].layer' "$OUT/secret-scan.json" 2>/dev/null | grep -q 'valeur' \
  && ok "couche « valeur » identifiée" || fail "couche : $(jq -r '.files[0].layer' "$OUT/secret-scan.json" 2>/dev/null)"
[ -s "$OUT/pack/PARTIAL.json" ] && ok "PARTIAL écrit" || fail "PARTIAL absent"

# ---- cas 4 : .env recopié -------------------------------------------------
log "cas 4 : fichier .env dans les sorties"
remise_a_zero envfile
printf 'X=1\n' > "$OUT/run.env"
lancer
[ -e "$OUT/run.env" ] && fail ".env non déplacé" || ok ".env mis en quarantaine"
[ -e "$OUT/pack/PARTIAL.json" ] && ok "PARTIAL écrit pour un .env" || fail "PARTIAL absent"

# ---- cas L1 : poussée réelle (s5cmd + fake-s3) sans S3_REGION ni bench.env ----
# exec-rehearsal : lancé par un runner hors bootstrap, pack.sh mourait sur
# « S3_REGION: unbound variable » au moment de pousser.
log "cas L1 : poussée sans S3_REGION (s5cmd réel, fake-s3 local)"
if command -v s5cmd >/dev/null 2>&1; then
  remise_a_zero sans-region
  mkdir -p "$W/s3root"
  node "$B/fake-s3.mjs" --root "$W/s3root" --port 0 > "$W/fake-s3.out" 2>&1 &
  fs_pid=$!
  for _ in $(seq 1 50); do grep -q '^fake-s3 [0-9]' "$W/fake-s3.out" 2>/dev/null && break; sleep 0.1; done
  port=$(sed -n 's/^fake-s3 \([0-9]*\).*/\1/p' "$W/fake-s3.out")
  env -u S3_REGION -u AWS_REGION -u AWS_DEFAULT_REGION BENCH_OUT=$OUT BENCH_RUN=$RUN BENCH_QUARANTINE=$QUAR \
    S3_ENV_FILE=$W/s3.env S3_ENDPOINT="http://127.0.0.1:$port" PUSH_BACKOFF_S=0 \
    "$B/pack.sh" --role a > "$W/sans-region.log" 2>&1
  rc=$?
  kill "$fs_pid" 2>/dev/null || true
  [ "$rc" -eq 0 ] && ok "pack.sh pousse sans S3_REGION (sortie 0)" || fail "sans S3_REGION : sortie $rc ($(tail -2 "$W/sans-region.log"))"
  grep -q 'unbound variable' "$W/sans-region.log" && fail "variable non liée" || ok "aucune variable non liée"
  [ -s "$W/s3root/campaign-v1/results/a/DONE.json" ] && ok "DONE.json poussé sous campaign-v1/results/a/" \
    || fail "rien sous campaign-v1/results/a/ : $(find "$W/s3root" -type f | head -3 | tr '\n' ' ')"
else
  printf 'skip   s5cmd absent : poussée réelle non exercée\n'
fi

if [ "$RC" -eq 0 ]; then
  printf 'PASS pack.test.sh (%s)\n' "$W"
else
  printf 'FAIL pack.test.sh — voir %s\n' "$W"
fi
exit "$RC"
