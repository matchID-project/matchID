#!/usr/bin/env bash
# collect.test.sh — recette de collect.sh (B5), sans bucket.
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B5, done-check)
# et revue globale R10 (un ordre de destruction est TOUJOURS écrit : marqueurs
# DONE / PARTIAL / SHA-MISMATCH / NONE, plus `evidence_complete`).
#
# La recette rejoue la collecte sur un dossier local qui imite le préfixe S3
# (`results/a/`), ce que collect.sh accepte par `--source local:<dir>`. Cinq cas :
#   1. tarball et empreinte corrects → collecte, extraction, ordre `DONE`,
#      evidence_complete yes ;
#   2. un octet tronqué → second téléchargement, puis ordre `SHA-MISMATCH`,
#      evidence_complete no, archive NON extraite (le plan B5 disait « sortie 1
#      et aucun ordre » : la revue R10 le remplace, une VM doit mourir) ;
#   3. BOOT.json seul → « encore en démarrage », échéance atteinte, ordre `NONE` ;
#   4. deux tarballs → celui que le marqueur désigne, pas le plus récent du
#      listing ;
#   5. téléchargement impossible → 3 essais (retrait, puis échec), ordre `NONE`
#      à la place d'une sortie sèche.
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/.
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-collect}
VM=a
RC=0

log() { printf '[collect.test] %s\n' "$*"; }
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }

rm -rf "$W"
mkdir -p "$W"

# Un arbre de résultats plausible : un rapport fair-ab, un fichier de phase, un
# échantillon de sampler.
mk_tree() {
  local d=$1
  mkdir -p "$d/fair-ab" "$d/run"
  printf '{"count":28917511,"survived_index":true}\n' > "$d/fair-ab/es.json"
  printf 'es-load\n' > "$d/phase"
  printf '{"kind":"host","t":"2026-12-06T10:00:00.000Z","steal_ticks":1,"steal_pct":0,"mem_available_kib":1000,"swap_used_kib":0,"swap_free_kib":0,"swap_total_kib":0}\n' \
    > "$d/sampler.ndjson"
}

# mk_bucket <cas> <run-id> : bucket avec tarball + sha256, sans marqueur.
mk_bucket() {
  local cas=$1 id=$2 root="$W/cas$1"
  mkdir -p "$root/bucket/results/$VM" "$root/results" "$root/tree"
  mk_tree "$root/tree/out"
  ( cd "$root/tree/out" && tar --zstd -cf "$root/bucket/results/$VM/$id.tar.zst" . )
  ( cd "$root/bucket/results/$VM" && sha256sum "$id.tar.zst" > "$id.tar.zst.sha256" )
}

mk_marker() {
  # mk_marker <cas> <DONE|PARTIAL> <run-id> <archive-file>
  local cas=$1 kind=$2 id=$3 file=$4 archive
  archive=$W/cas$cas/bucket/results/$VM/$file
  jq -nc --arg marker "$kind" --arg runId "$id" --arg file "$file" \
    --arg sha "$(sha256sum "$archive" | cut -d' ' -f1)" --argjson bytes "$(stat -c %s "$archive")" \
    '{marker:$marker, role:"a", runId:$runId, at:"2026-12-06T14:20:00Z", host:"bench-engine-2026-12-a", reason:"run completed",
      evidence_complete:true, archive:{file:$file, sha256:$sha, bytes:$bytes}}' \
    > "$W/cas$cas/bucket/results/$VM/$kind.json"
}

run_collect() {
  local cas=$1 log_f=$2
  shift 2
  local root="$W/cas$cas"
  # review-fix3 F7 : --since et --expect-host sont obligatoires dès qu'un
  # marqueur peut donner un ordre autre que NONE.
  RETRY_BASE_S=${RETRY_BASE_S:-1} OUT="$root/results" "$B/collect.sh" "$VM" --source "local:$root/bucket" \
    --out "$root/results" --since 2026-12-06T00:00:00Z --expect-host 'bench-engine-2026-12-a' "$@" > "$log_f" 2>&1
}

order() { printf '%s/cas%s/results/%s/destroy-order-%s.md' "$W" "$1" "$VM" "$VM"; }

# ---- cas 1 : collecte nominale --------------------------------------------
log "cas 1 : tarball et empreinte corrects"
ID=a-fakevm-20261206T100000Z
mk_bucket 1 "$ID"
mk_marker 1 DONE "$ID" "$ID.tar.zst"
run_collect 1 "$W/case1.log" --once
rc=$?
[ "$rc" -eq 0 ] && ok "collect.sh sort en 0" || fail "collect.sh sort en $rc (voir $W/case1.log)"
R=$W/cas1/results/$VM
[ -s "$R/$ID.tar.zst" ] && ok "tarball collecté" || fail "tarball absent de $R"
[ -s "$R/$ID.tar.zst.sha256" ] && ok "empreinte collectée" || fail "empreinte absente"
[ -s "$R/$ID/fair-ab/es.json" ] && ok "archive extraite" || fail "archive non extraite"
O=$(order 1)
if [ -s "$O" ]; then
  ok "ordre de destruction écrit"
  grep -q '^- Marker: DONE$' "$O" && ok "marqueur DONE inscrit" || fail "marqueur DONE absent de l'ordre"
  grep -q '^- Evidence complete: yes$' "$O" && ok "evidence_complete: yes" || fail "evidence_complete absent"
  grep -q "bench-engine-2026-12-$VM" "$O" && ok "nom de ressource inscrit" || fail "nom de ressource absent"
  grep -q 'Channel (revue R10' "$O" && ok "canal de l'ordre inscrit" || fail "canal de l'ordre absent"
  grep -q 'returns the receipt' "$O" && ok "reçu k8s décrit" || fail "reçu k8s non décrit"
else
  fail "ordre de destruction absent"
fi

# ---- cas 2 : un octet tronqué ---------------------------------------------
log "cas 2 : un octet de moins dans le tarball distant (revue R10)"
ID=a-fakevm-20261206T110000Z
mk_bucket 2 "$ID"
mk_marker 2 DONE "$ID" "$ID.tar.zst"
size=$(stat -c %s "$W/cas2/bucket/results/$VM/$ID.tar.zst")
truncate -s $((size - 1)) "$W/cas2/bucket/results/$VM/$ID.tar.zst"
run_collect 2 "$W/case2.log" --once
rc=$?
[ "$rc" -eq 3 ] && ok "corrupt archive remains pending" || fail "corrupt archive accepted"
grep -q 'Archive size or digest differs' "$W/case2.log" && ok "archive mismatch visible" || fail "archive mismatch missing"
O=$(order 2)
if [ -s "$O" ]; then
  grep -q '^- Marker: NONE$' "$O" && ok "no collection receipt" || fail "marqueur : $(grep '^- Marker:' "$O")"
  grep -q '^- Evidence complete: no$' "$O" && ok "evidence_complete: no" || fail "evidence_complete non dit"
else
  fail "aucun ordre de destruction (c'est le défaut R10)"
fi
[ -d "$W/cas2/results/$VM/$ID" ] && fail "archive extraite malgré une empreinte fausse" || ok "archive non extraite"

# ---- cas 3 : BOOT.json seul ----------------------------------------------
log "cas 3 : BOOT.json seul (encore en démarrage)"
ID=a-fakevm-20261206T120000Z
mk_bucket 3 "$ID"
rm -f "$W/cas3/bucket/results/$VM/$ID.tar.zst" "$W/cas3/bucket/results/$VM/$ID.tar.zst.sha256"
printf '{"phase":"BOOT","at":"2026-12-06T12:00:00Z","role":"a"}\n' > "$W/cas3/bucket/results/$VM/BOOT.json"
run_collect 3 "$W/case3.log" --once
rc=$?
[ "$rc" -eq 3 ] && ok "sortie 3 (rien d'exploitable)" || fail "sortie $rc (3 attendu)"
grep -q 'encore en démarrage' "$W/case3.log" && ok "démarrage distingué de la mort" || fail "BOOT.json non interprété"
O=$(order 3)
if [ -s "$O" ]; then
  ok "ordre écrit sans marqueur"
  grep -q '^- Marker: NONE$' "$O" && ok "marqueur NONE" || fail "marqueur : $(grep '^- Marker:' "$O")"
  grep -q '^- Evidence complete: no$' "$O" && ok "evidence_complete: no" || fail "evidence_complete non dit"
else
  fail "aucun ordre écrit sans marqueur (défaut R10)"
fi

# ---- cas 4 : deux tarballs, le marqueur choisit ---------------------------
log "cas 4 : deux tarballs, le marqueur désigne le bon"
REAL=a-fakevm-20261206T130000Z
STALE=a-zzz-20261206T090000Z
mk_bucket 4 "$REAL"
mkdir -p "$W/cas4/stale/out"
printf 'stale\n' > "$W/cas4/stale/out/vieux.txt"
( cd "$W/cas4/stale/out" && tar --zstd -cf "$W/cas4/bucket/results/$VM/$STALE.tar.zst" . )
( cd "$W/cas4/bucket/results/$VM" && sha256sum "$STALE.tar.zst" > "$STALE.tar.zst.sha256" )
mk_marker 4 DONE "$REAL" "$REAL.tar.zst"
run_collect 4 "$W/case4.log" --once
rc=$?
[ "$rc" -eq 0 ] && ok "collect.sh sort en 0" || fail "collect.sh sort en $rc (voir $W/case4.log)"
grep -q "tarball désigné par le marqueur : $REAL.tar.zst" "$W/case4.log" \
  && ok "tarball du marqueur retenu" || fail "le marqueur n'a pas désigné le tarball"
[ -s "$W/cas4/results/$VM/$REAL/fair-ab/es.json" ] && ok "bonne archive extraite" || fail "mauvaise archive extraite"
[ -e "$W/cas4/results/$VM/$STALE.tar.zst" ] && fail "le tarball périmé a été téléchargé" || ok "tarball périmé ignoré"
rm -f "$W/cas4/bucket/results/$VM/$REAL.tar.zst"
rm -rf "$W/cas4/results/$VM"
run_collect 4 "$W/case4-missing.log" --once
[ "$?" -eq 3 ] && [ ! -e "$W/cas4/results/$VM/$STALE.tar.zst" ] \
  && ok "missing named archive leaves the alternate archive untouched" || fail "collector accepted an alternate archive"

ID=a-fakevm-20261206T135000Z
mk_bucket 4b "$ID"
mk_marker 4b DONE "$ID" "$ID.tar.zst"
archive="$W/cas4b/bucket/results/$VM/$ID.tar.zst"
printf '%s  %s\n' "$(sha256sum "$archive" | cut -d' ' -f1)" "$STALE.tar.zst" > "$archive.sha256"
run_collect 4b "$W/case4b.log" --once
[ "$?" -eq 3 ] && grep -q 'differs between marker and sidecar' "$W/case4b.log" \
  && ok "sidecar must name the marked archive" || fail "wrong filename accepted"

# ---- cas 5 : téléchargement impossible, 3 essais -------------------------
log "cas 5 : tarball injoignable (3 essais, puis ordre NONE)"
ID=a-fakevm-20261206T140000Z
mk_bucket 5 "$ID"
mk_marker 5 PARTIAL "$ID" "$ID.tar.zst"
rm -f "$W/cas5/bucket/results/$VM/$ID.tar.zst"
ln -s "$W/cas5/bucket/results/$VM/absent.tar.zst" "$W/cas5/bucket/results/$VM/$ID.tar.zst"
run_collect 5 "$W/case5.log" --once
rc=$?
[ "$rc" -eq 3 ] && ok "sortie 3 après échecs" || fail "sortie $rc (3 attendu)"
grep -q 'essai 1/3' "$W/case5.log" && ok "premier essai tracé" || fail "pas de trace d'essai"
grep -q 'essai 2/3' "$W/case5.log" && ok "deuxième essai tracé" || fail "pas de deuxième essai"
grep -q 'nouvel essai dans 1s' "$W/case5.log" && ok "attente 1s avant l'essai 2 (backoff)" || fail "backoff 1s absent"
grep -q 'nouvel essai dans 2s' "$W/case5.log" && ok "attente 2s avant l'essai 3 (backoff)" || fail "backoff 2s absent"
grep -q 'en échec après 3 essais' "$W/case5.log" && ok "trois essais puis abandon" || fail "pas d'abandon après 3 essais"
O=$(order 5)
if [ -s "$O" ]; then
  grep -q '^- Marker: NONE$' "$O" && ok "ordre NONE écrit malgré l'échec" || fail "marqueur : $(grep '^- Marker:' "$O")"
else
  fail "aucun ordre après échec de téléchargement (défaut R10)"
fi

# ---- cas 6 : source S3, identifiants mappés, erreur d'accès (W1-19) -------
# Sur la station, `BENCH_S3_*` vient de `.env` et `/etc/bench/s3.env` n'existe
# pas : la version revue partait sans identifiants, le listage échouait en
# silence et la collecte écrivait un ordre NONE alors que les preuves étaient
# dans le bucket. Le faux s5cmd ci-dessous note ce qu'il reçoit.
log "cas 6 : source S3 (identifiants BENCH_S3_* mappés, puis accès refusé)"
S5BIN=$W/s5bin
S5LOG=$W/s5cmd.log
S5BUCKET=$W/s5bucket
# Le faux s5cmd range les objets sous la clé complète (`bucket/préfixe/…`),
# comme un vrai bucket : collect.sh liste `s3://bucket/campaign-v1/results/a/`.
S5KEY=$S5BUCKET/bucket-de-test/campaign-v1/results/$VM
mkdir -p "$S5BIN" "$S5KEY" "$W/cas6/results" "$W/cas6/tree/out"
mk_tree "$W/cas6/tree/out"
ID=a-fakevm-20261206T150000Z
( cd "$W/cas6/tree/out" && tar --zstd -cf "$S5KEY/$ID.tar.zst" . )
( cd "$S5KEY" && sha256sum "$ID.tar.zst" > "$ID.tar.zst.sha256" )
jq -nc --arg marker DONE --arg runId "$ID" --arg file "$ID.tar.zst" \
  --arg sha "$(sha256sum "$S5KEY/$ID.tar.zst" | cut -d' ' -f1)" --argjson bytes "$(stat -c %s "$S5KEY/$ID.tar.zst")" \
  '{marker:$marker, role:"a", runId:$runId, at:"2026-12-06T14:20:00Z", host:"bench-engine-2026-12-a", reason:"run completed",
    evidence_complete:true, archive:{file:$file, sha256:$sha, bytes:$bytes}}' \
  > "$S5KEY/DONE.json"
cat > "$S5BIN/s5cmd" <<'S5'
#!/usr/bin/env bash
# Faux s5cmd : `--endpoint-url URL ls s3://…` et `cp s3://… dest`. Il note ce
# qu'il reçoit des identifiants — la valeur du secret n'est jamais recopiée.
sec=${AWS_SECRET_ACCESS_KEY:+posé}
printf 'appel: %s | AWS_ACCESS_KEY_ID=%s AWS_SECRET_ACCESS_KEY=%s AWS_REGION=%s\n' \
  "$*" "${AWS_ACCESS_KEY_ID:-<vide>}" "${sec:-<vide>}" "${AWS_REGION:-<vide>}" >> "${S5_LOG:?}"
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --endpoint-url) shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
case "${FAKE_S5_MODE:-ok}" in
  denied) printf 'An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied\n' >&2; exit 4 ;;
  empty) printf 'ERROR no object found\n' >&2; exit 1 ;;
esac
case "${args[0]:-}" in
  ls)
    prefix=${args[1]#s3://}
    prefix=${prefix%/}
    for f in "${S5_BUCKET:?}/$prefix"/*; do
      [ -e "$f" ] || continue
      printf '2026-12-06 15:00:00  1234  s3://%s/%s\n' "$prefix" "${f##*/}"
    done
    ;;
  cp)
    src=${args[1]#s3://}
    cp "${S5_BUCKET:?}/$src" "${args[2]:?}" || exit 1
    ;;
  *) printf 'faux s5cmd : commande inattendue\n' >&2; exit 2 ;;
esac
S5
chmod 755 "$S5BIN/s5cmd"
run_collect_s3() {
  local cas=$1 log_f=$2
  shift 2
  env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_REGION -u AWS_DEFAULT_REGION \
    PATH="$S5BIN:$PATH" S5_LOG="$S5LOG" S5_BUCKET="$S5BUCKET" \
    BENCH_S3_BUCKET=bucket-de-test BENCH_S3_ACCESS_KEY=AKIAFACTICE000 \
    BENCH_S3_SECRET_KEY=fausse-valeur S3_ENDPOINT=http://127.0.0.1:9 \
    RETRY_BASE_S=1 OUT="$W/cas$cas/results" \
    "$B/collect.sh" "$VM" --out "$W/cas$cas/results" --since 2026-12-06T00:00:00Z --expect-host 'bench-engine-2026-12-a' "$@" > "$log_f" 2>&1
}
: > "$S5LOG"
run_collect_s3 6a "$W/case6a.log" --once
rc=$?
[ "$rc" -eq 0 ] && ok "collecte S3 terminée (sortie 0)" || fail "collecte S3 : sortie $rc ($(tail -2 "$W/case6a.log"))"
grep -q 'AWS_ACCESS_KEY_ID=AKIAFACTICE000 AWS_SECRET_ACCESS_KEY=posé' "$S5LOG" \
  && ok "BENCH_S3_* mappés en AWS_* avant s5cmd (W1-19)" || fail "s5cmd sans identifiants : $(head -1 "$S5LOG")"
grep -q 'AWS_REGION=fr-par' "$S5LOG" && ok "région transmise depuis S3_REGION" || fail "AWS_REGION absente"
O=$W/cas6a/results/$VM/destroy-order-$VM.md
[ -s "$O" ] && grep -q '^- Marker: DONE$' "$O" && ok "ordre DONE écrit depuis la source S3" || fail "ordre DONE absent ($O)"
grep -q 'identifiants S3 posés depuis BENCH_S3_' "$W/case6a.log" && ok "mappage tracé sans afficher les valeurs" || fail "mappage non tracé"
# Erreur d'accès : sortie 4, message explicite, et SURTOUT aucun ordre NONE.
FAKE_S5_MODE=denied run_collect_s3 6c "$W/case6c.log" --once
rc=$?
[ "$rc" -eq 4 ] && ok "accès refusé : sortie 4 (W1-19)" || fail "accès refusé : sortie $rc (4 attendu)"
grep -q 'listage S3' "$W/case6c.log" && ok "message de refus explicite" || fail "message de refus absent"
if [ -e "$W/cas6c/results/$VM/destroy-order-$VM.md" ]; then
  grep -q '^- Marker: NONE$' "$W/cas6c/results/$VM/destroy-order-$VM.md" \
    && fail "ordre NONE écrit malgré un refus d'accès (W1-19)" || ok "aucun ordre NONE sur refus (ordre présent mais pas NONE)"
else
  ok "aucun ordre écrit sur refus d'accès (la VM survit)"
fi
# Bucket vide : s5cmd sort en erreur sans objet — on continue d'attendre, pas de
# sortie 4 (ce n'est ni un refus ni un bucket inexistant).
FAKE_S5_MODE=empty run_collect_s3 6d "$W/case6d.log" --once
rc=$?
[ "$rc" -eq 3 ] && ok "bucket vide : sortie 3 (aucun marqueur), pas 4" || fail "bucket vide : sortie $rc (3 attendu)"

# ---- cas 7 : échéance déduite de --t0, refus d'un --until trop tôt (W1-27) --
# La « fin nominale » du plan (T0+4:30) est plus tôt que l'échéance du runner
# (T0+6:30) plus la poussée : un opérateur qui la donnait faisait écrire un
# ordre NONE et détruisait une VM qui mesurait encore.
log "cas 7 : --t0 déduit l'échéance et refuse un --until trop tôt"
mkdir -p "$W/cas7/bucket/results/$VM" "$W/cas7/results"
T0=$(date -u +%Y-%m-%dT%H:%M:%SZ)
timeout 60 "$B/collect.sh" "$VM" --source "local:$W/cas7/bucket" --out "$W/cas7/results" \
  --t0 "$T0" --once > "$W/case7a.log" 2>&1
rc=$?
grep -q -- '--until déduit de --t0 : .*(rôle a : T0 + 445 min)' "$W/case7a.log" && ok "--until déduit de --t0 pour A : T0 + 7:25 (RUN_MAX_S 25200 + pack 900 + poussée 45 + marge 555, F7)" || fail "--until non déduit : $(grep -- '--until' "$W/case7a.log")"
[ "$rc" -eq 3 ] && ok "échéance déduite : aucun marqueur, sortie 3" || fail "sortie $rc (3 attendu)"
EARLY=$(date -u -d "@$(( $(date -u -d "$T0" +%s) + 600 ))" +%Y-%m-%dT%H:%M:%SZ)
timeout 60 "$B/collect.sh" "$VM" --source "local:$W/cas7/bucket" --out "$W/cas7b/results" \
  --t0 "$T0" --until "$EARLY" --once > "$W/case7b.log" 2>&1
rc=$?
[ "$rc" -eq 1 ] && ok "un --until antérieur à T0+7 h est refusé (sortie 1)" || fail "sortie $rc (1 attendu)"
grep -q 'la VM peut encore mesurer' "$W/case7b.log" && ok "refus expliqué (la VM peut encore mesurer)" || fail "refus non expliqué"
[ -e "$W/cas7b/results/$VM/destroy-order-$VM.md" ] \
  && fail "un ordre a été écrit malgré le refus" || ok "aucun ordre de destruction écrit sur refus"
timeout 60 "$B/collect.sh" "$VM" --source "local:$W/cas7/bucket" --out "$W/cas7c/results" \
  --t0 "$T0" --until "$EARLY" --force --once > "$W/case7c.log" 2>&1
rc=$?
[ "$rc" -eq 3 ] && ok "--force passe outre l'échéance (sortie 3)" || fail "--force : sortie $rc (3 attendu)"

# ---- cas 8 : review-fix3 F7 — borne par rôle, --since/--expect-host requis --
log "cas 8 : F7 — borne de B à T0+7:55 ; marqueur sans --since/--expect-host → aucun ordre"
mkdir -p "$W/cas8/bucket/results/b" "$W/cas8/results"
timeout 60 "$B/collect.sh" b --source "local:$W/cas8/bucket" --out "$W/cas8/results" \
  --t0 "$T0" --once > "$W/case8a.log" 2>&1
grep -q -- '(rôle b : T0 + 475 min)' "$W/case8a.log" && ok "borne de B = T0 + 7:55 (RUN_MAX_S 27000, F7)" || fail "borne B : $(grep -- '--until' "$W/case8a.log")"
B730=$(date -u -d "@$(( $(date -u -d "$T0" +%s) + 27000 ))" +%Y-%m-%dT%H:%M:%SZ)
timeout 60 "$B/collect.sh" b --source "local:$W/cas8/bucket" --out "$W/cas8b/results" \
  --t0 "$T0" --until "$B730" --once > "$W/case8b.log" 2>&1
rc=$?
[ "$rc" -eq 1 ] && ok "B : un --until à T0+7:30 (échéance du runner B) est refusé" || fail "B à T0+7:30 : sortie $rc (1 attendu)"
ID8=a-fakevm-20261206T100000Z
mk_bucket 8c "$ID8"
mk_marker 8c DONE "$ID8" "$ID8.tar.zst"
RETRY_BASE_S=1 OUT="$W/cas8c/results" timeout 60 "$B/collect.sh" "$VM" --source "local:$W/cas8c/bucket" \
  --out "$W/cas8c/results" --once > "$W/case8c.log" 2>&1
rc=$?
[ "$rc" -eq 1 ] && ok "marqueur DONE sans --since/--expect-host : sortie 1" || fail "sans bornes : sortie $rc (1 attendu)"
[ -e "$W/cas8c/results/$VM/destroy-order-$VM.md" ] && fail "un ordre de destruction a été écrit sans --since/--expect-host" \
  || ok "aucun ordre de destruction sans --since/--expect-host"
grep -q 'obligatoires pour écrire un ordre autre que NONE' "$W/case8c.log" && ok "refus expliqué" || fail "refus non expliqué"
RETRY_BASE_S=1 OUT="$W/cas8c/results" timeout 60 "$B/collect.sh" "$VM" --source "local:$W/cas8c/bucket" \
  --out "$W/cas8c/results" --since 2026-12-06T00:00:00Z --expect-host 'autre-hote' --once > "$W/case8d.log" 2>&1
grep -q "marqueur ignoré : hôte 'bench-engine-2026-12-a'" "$W/case8d.log" && ok "--expect-host d'une autre machine : marqueur ignoré" || fail "hôte non contrôlé"

# ---- 9. VM C : préfixe campaign-v1-c par défaut (bundle 18) ----------------
: > "$S5LOG"
env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u S3_PREFIX PATH="$S5BIN:$PATH" S5_LOG="$S5LOG" S5_BUCKET="$S5BUCKET" FAKE_S5_MODE=empty \
  BENCH_S3_BUCKET=bucket-de-test BENCH_S3_ACCESS_KEY=AKIAFACTICE000 BENCH_S3_SECRET_KEY=fausse-valeur S3_ENDPOINT=http://127.0.0.1:9 \
  RETRY_BASE_S=1 timeout 60 "$B/collect.sh" c --out "$W/cas9/results" --once > "$W/case9.log" 2>&1
rc=$?
grep -q 'ls s3://bucket-de-test/campaign-v1-c/results/c/' "$S5LOG" && [ "$rc" -eq 3 ] \
  && ok "VM C : listage sous campaign-v1-c/results/c/ par défaut (rien encore : sortie 3)" || fail "VM C : préfixe $(head -1 "$S5LOG"), sortie $rc"
: > "$S5LOG"
env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u S3_PREFIX PATH="$S5BIN:$PATH" S5_LOG="$S5LOG" S5_BUCKET="$S5BUCKET" FAKE_S5_MODE=empty \
  BENCH_S3_BUCKET=bucket-de-test BENCH_S3_ACCESS_KEY=AKIAFACTICE000 BENCH_S3_SECRET_KEY=fausse-valeur S3_ENDPOINT=http://127.0.0.1:9 \
  RETRY_BASE_S=1 timeout 60 "$B/collect.sh" d --out "$W/cas9d/results" --once > "$W/case9d.log" 2>&1
rc=$?
grep -q 'ls s3://bucket-de-test/campaign-v1-d/results/d/' "$S5LOG" && [ "$rc" -eq 3 ] \
  && ok "VM D : listage sous campaign-v1-d/results/d/ par défaut (rien encore : sortie 3)" || fail "VM D : préfixe $(head -1 "$S5LOG"), sortie $rc"
: > "$S5LOG"
env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u S3_PREFIX PATH="$S5BIN:$PATH" S5_LOG="$S5LOG" S5_BUCKET="$S5BUCKET" FAKE_S5_MODE=empty \
  BENCH_S3_BUCKET=bucket-de-test BENCH_S3_ACCESS_KEY=AKIAFACTICE000 BENCH_S3_SECRET_KEY=fausse-valeur S3_ENDPOINT=http://127.0.0.1:9 \
  RETRY_BASE_S=1 timeout 60 "$B/collect.sh" e --out "$W/cas9e/results" --once > "$W/case9e.log" 2>&1
rc=$?
grep -q 'ls s3://bucket-de-test/campaign-v1-e/results/e/' "$S5LOG" && [ "$rc" -eq 3 ] \
  && ok "VM E : listage sous campaign-v1-e/results/e/ par défaut (rien encore : sortie 3)" || fail "VM E : préfixe $(head -1 "$S5LOG"), sortie $rc"
: > "$S5LOG"
env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u S3_PREFIX PATH="$S5BIN:$PATH" S5_LOG="$S5LOG" S5_BUCKET="$S5BUCKET" FAKE_S5_MODE=empty \
  BENCH_S3_BUCKET=bucket-de-test BENCH_S3_ACCESS_KEY=AKIAFACTICE000 BENCH_S3_SECRET_KEY=fausse-valeur S3_ENDPOINT=http://127.0.0.1:9 \
  RETRY_BASE_S=1 timeout 60 "$B/collect.sh" g --out "$W/cas9g/results" --once > "$W/case9g.log" 2>&1
rc=$?
grep -q 'ls s3://bucket-de-test/campaign-v1-g/results/g/' "$S5LOG" && [ "$rc" -eq 3 ] \
  && ok "VM G : listage sous campaign-v1-g/results/g/ par défaut" || fail "VM G : préfixe $(head -1 "$S5LOG"), sortie $rc"
: > "$S5LOG"
env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY PATH="$S5BIN:$PATH" S5_LOG="$S5LOG" S5_BUCKET="$S5BUCKET" FAKE_S5_MODE=empty S3_PREFIX=autre-prefixe \
  BENCH_S3_BUCKET=bucket-de-test BENCH_S3_ACCESS_KEY=AKIAFACTICE000 BENCH_S3_SECRET_KEY=fausse-valeur S3_ENDPOINT=http://127.0.0.1:9 \
  RETRY_BASE_S=1 timeout 60 "$B/collect.sh" c --out "$W/cas9b/results" --once > "$W/case9b.log" 2>&1
grep -q 'ls s3://bucket-de-test/autre-prefixe/results/c/' "$S5LOG" && ok "VM C : S3_PREFIX explicite respecté" || fail "VM C : S3_PREFIX explicite ignoré ($(head -1 "$S5LOG"))"
: > "$S5LOG"
env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u S3_PREFIX PATH="$S5BIN:$PATH" S5_LOG="$S5LOG" S5_BUCKET="$S5BUCKET" FAKE_S5_MODE=empty \
  BENCH_S3_BUCKET=bucket-de-test BENCH_S3_ACCESS_KEY=AKIAFACTICE000 BENCH_S3_SECRET_KEY=fausse-valeur S3_ENDPOINT=http://127.0.0.1:9 \
  RETRY_BASE_S=1 timeout 60 "$B/collect.sh" b --out "$W/cas9c/results" --once > "$W/case9c.log" 2>&1
grep -q 'ls s3://bucket-de-test/campaign-v1/results/b/' "$S5LOG" && ok "VM B : préfixe campaign-v1 inchangé" || fail "VM B : $(head -1 "$S5LOG")"
grep -q '^| server | `bench-engine-2026-12-c`' "$W/cas9/results/c/destroy-order-c.md" 2>/dev/null \
  && ok "ordre NONE de la VM C : serveur bench-engine-2026-12-c" || fail "ordre C : $(grep server "$W/cas9/results/c/destroy-order-c.md" 2>/dev/null)"

# ---- cas 10 : Run M Fleet (lot 6) — collect.sh --slot + supervise-m.sh multi-slot e2e ----
log "cas 10 : collect.sh --slot et supervise-m.sh (stage 0 merge, stage 1 SSH key push, READY->GO, late replica fallback, ABORT, batched destroy order)"

make_slot_done() {
  local root=$1 slot=$2 marker=${3:-DONE} host=${4:-bench-engine-2026-12-$2} extra_file=${5:-} extra_body=${6:-}
  local sdir="$W/mk-$slot-$$" rdir="$root/results/$slot"
  mkdir -p "$sdir" "$rdir"
  printf 'ok\n' > "$sdir/versions.txt"
  if [ -n "$extra_file" ]; then printf '%s\n' "$extra_body" > "$sdir/$extra_file"; fi
  local arc="run-$slot.tar.zst"
  tar --zstd -cf "$rdir/$arc" -C "$sdir" .
  (cd "$rdir" && sha256sum "$arc" > "$arc.sha256")
  local sha bytes
  sha=$(awk '{print $1}' "$rdir/$arc.sha256")
  bytes=$(stat -c %s "$rdir/$arc")
  jq -nc --arg m "$marker" --arg s "$slot" --arg f "$arc" --arg sha "$sha" --argjson b "$bytes" --arg h "$host" \
    '{marker:$m, role:"j", slot:$s, runId:("run-"+$s), at:"2026-12-20T12:00:00Z", host:$h, reason:"ok", evidence_complete:($m=="DONE"), archive:{file:$f, sha256:$sha, bytes:$b}}' \
    > "$rdir/$marker.json"
  rm -rf "$sdir"
}

# 10a. collect.sh --slot collects m-build-es with PRO2-L / 150 GB destroy order
FS10="$W/fake-s3-fleet"
make_slot_done "$FS10" m-build-es DONE
if RETRY_BASE_S=0 bash "$B/collect.sh" j --slot m-build-es --source "local:$FS10" --once \
   --since "2026-12-20T11:00:00Z" --expect-host "bench-engine-2026-12-m-build-es" --out "$W/c10a" > "$W/c10a.log" 2>&1 \
   && grep -q 'bench-engine-2026-12-m-build-es' "$W/c10a/m-build-es/destroy-order-m-build-es.md" \
   && grep -q 'PRO2-L' "$W/c10a/m-build-es/destroy-order-m-build-es.md" \
   && grep -q '150 GB sbs_5k' "$W/c10a/m-build-es/destroy-order-m-build-es.md"; then
  ok "cas 10a : collect.sh --slot m-build-es collecte et écrit PRO2-L / 150 GB"
else
  fail "cas 10a : collect.sh --slot m-build-es ($(cat "$W/c10a.log"))"
fi

# 10b. supervise-m.sh Stage 0 merges 3 builder snap-manifest parts + batched destroy order
mkdir -p "$FS10/snap/parts"
for spec in "m-build-es|es|m-es" "m-build-cand|surch-candidate|m-surch-30c85e8" "m-build-base|surch-baseline|m-surch-6f21b85"; do
  IFS='|' read -r slot eng sub <<< "$spec"
  [ "$slot" != m-build-es ] && make_slot_done "$FS10" "$slot" DONE
  jq -nc --arg prefix "campaign-v1-m" --arg s "$slot" --arg e "$eng" --arg sub "$sub" \
    '{schema:"campaign-v1/snap-manifest-part", prefix:$prefix, slot:$s, engine:$e, snap_subdir:$sub, snap_name:("snap-"+$sub), base_path:($prefix+"/snap/"+$sub), image:"img", docs:10000, bytes:1234, snapshot_wall_s:1.2, ok:true, indexing:{engine:$e, docs:10000, wall_s:2.0, docs_per_s:5000}}' \
    > "$FS10/snap/parts/$slot.json"
done
if bash "$B/supervise-m.sh" --stage=0 --source "local:$FS10" --out "$W/sup0" \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --max-wait-s=15 > "$W/sup0.log" 2>&1 \
   && jq -e '.schema == "campaign-v1/snap-manifest" and (.builders | length == 3) and (.indexing | length == 3) and (.builders | all(.prefix == "campaign-v1-m" and (.base_path | startswith("campaign-v1-m/snap/"))))' "$FS10/snap/snap-manifest.json" >/dev/null \
   && grep -q 'bench-engine-2026-12-m-build-es' "$W/sup0/destroy-order-m-fleet.md" \
   && grep -q 'bench-engine-2026-12-m-build-cand' "$W/sup0/destroy-order-m-fleet.md" \
   && grep -q 'bench-engine-2026-12-m-build-base' "$W/sup0/destroy-order-m-fleet.md"; then
  ok "cas 10b : supervise-m.sh stage 0 fusionne snap-manifest.json et écrit l'ordre groupé"
else
  fail "cas 10b : supervise-m.sh stage 0 ($(cat "$W/sup0.log"))"
fi

# 10b2. supervise-m.sh Stage 0 refuses snap-manifest part from another prefix or un-namespaced base_path
FS10B2="$W/fake-s3-s0-cross"
mkdir -p "$FS10B2/snap/parts" "$FS10B2/results"
make_slot_done "$FS10B2" m-build-es DONE
make_slot_done "$FS10B2" m-build-cand DONE
make_slot_done "$FS10B2" m-build-base DONE
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mi", slot:"m-build-es", engine:"es", snap_subdir:"m-es", snap_name:"snap-m-es", base_path:"campaign-v1-mi/snap/m-es", image:"img", docs:10, bytes:1, snapshot_wall_s:0.1, ok:true, indexing:{engine:"es", docs:10, wall_s:0.1, docs_per_s:100}}' \
  > "$FS10B2/snap/parts/m-build-es.json"
if bash "$B/supervise-m.sh" --stage=0 --prefix=campaign-v1-m --source "local:$FS10B2" --out "$W/sup0-b2" \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --max-wait-s=10 > "$W/sup0-b2.log" 2>&1 \
   && grep -q "belongs to prefix 'campaign-v1-mi' (expected 'campaign-v1-m')" "$W/sup0-b2.log" \
   && [ ! -e "$FS10B2/snap/snap-manifest.json" ]; then
  ok "cas 10b2 : supervise-m.sh stage 0 refuse de fusionner une part d'un autre préfixe"
else
  fail "cas 10b2 : supervise-m.sh cross-prefix part ($(cat "$W/sup0-b2.log" 2>/dev/null || true))"
fi

# 10b3. supervise-m.sh Stage 0 with --build-slots=m-build-cand,m-build-base (2 surch slots only)
FS10B3="$W/fake-s3-s0-2surch"
mkdir -p "$FS10B3/results" "$FS10B3/sync" "$FS10B3/snap/parts" "$W/sup0-b3"
make_slot_done "$FS10B3" m-build-cand DONE
make_slot_done "$FS10B3" m-build-base DONE
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mi", slot:"m-build-cand", engine:"surch-candidate", snap_subdir:"m-surch-lotb123", snap_name:"snap-m-surch-lotb123", base_path:"campaign-v1-mi/snap/m-surch-lotb123", image:"img", docs:20, bytes:2, snapshot_wall_s:0.2, ok:true, indexing:{engine:"surch-candidate", docs:20, wall_s:0.2, docs_per_s:100}}' \
  > "$FS10B3/snap/parts/m-build-cand.json"
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mi", slot:"m-build-base", engine:"surch-baseline", snap_subdir:"m-surch-3dbf467", snap_name:"snap-m-surch-3dbf467", base_path:"campaign-v1-mi/snap/m-surch-3dbf467", image:"img", docs:20, bytes:2, snapshot_wall_s:0.2, ok:true, indexing:{engine:"surch-baseline", docs:20, wall_s:0.2, docs_per_s:100}}' \
  > "$FS10B3/snap/parts/m-build-base.json"
if bash "$B/supervise-m.sh" --stage=0 --build-slots=m-build-cand,m-build-base --prefix=campaign-v1-mi --source "local:$FS10B3" --out "$W/sup0-b3" \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --max-wait-s=10 > "$W/sup0-b3.log" 2>&1 \
   && ! grep -q 'missing snap-manifest part for m-build-es' "$W/sup0-b3.log" \
   && jq -e '.verdict == "PASS" and (.builders | length) == 2 and ([.builders[].slot] == ["m-build-cand","m-build-base"])' "$FS10B3/snap/snap-manifest.json" >/dev/null \
   && grep -q 'Stage 0 builder verdict=PASS' "$W/sup0-b3.log" \
   && ! bash "$B/supervise-m.sh" --stage=0 --build-slots=m-build-bad --out "$W/sup0-bad" --dry-run 2>/dev/null \
   && ! bash "$B/supervise-m.sh" --stage=0 --build-slots=m-build-cand,m-build-cand --out "$W/sup0-dup" --dry-run 2>/dev/null; then
  ok "cas 10b3 : supervise-m.sh stage 0 --build-slots=m-build-cand,m-build-base fusionne les 2 slots surch sans alerte ES"
else
  fail "cas 10b3 : supervise-m.sh --build-slots ($(cat "$W/sup0-b3.log" 2>/dev/null || true))"
fi

# 10b4. supervise-m.sh Stage 0 surfaces FAIL verdict and reasons visibly when data_loss_docs / count_mismatch / failed_subchunks fail
FS10B4="$W/fake-s3-s0-fail"
mkdir -p "$FS10B4/results" "$FS10B4/sync" "$FS10B4/snap/parts" "$W/sup0-b4"
make_slot_done "$FS10B4" m-build-cand PARTIAL
make_slot_done "$FS10B4" m-build-base DONE
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mlb", slot:"m-build-cand", engine:"surch-candidate", snap_subdir:"m-surch-lotb123", snap_name:"snap-m-surch-lotb123", base_path:"campaign-v1-mlb/snap/m-surch-lotb123", image:"img", docs:29357100, expected:29357141, count_match:false, data_loss_docs:41, failed_subchunks:1, bytes:2, snapshot_wall_s:0.2, ok:false, bulk_ok:false, verdict:"FAIL", bulk_fail_reasons:["count_mismatch:29357100!=29357141","failed_subchunks:1","data_loss_docs:41"], indexing:{engine:"surch-candidate", docs:29357100, expected:29357141, data_loss_docs:41, failed_subchunks:1, ok:false, bulk_ok:false, verdict:"FAIL", bulk_fail_reasons:["count_mismatch:29357100!=29357141","failed_subchunks:1","data_loss_docs:41"], wall_s:0.2, docs_per_s:100}}' \
  > "$FS10B4/snap/parts/m-build-cand.json"
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mlb", slot:"m-build-base", engine:"surch-baseline", snap_subdir:"m-surch-3dbf467", snap_name:"snap-m-surch-3dbf467", base_path:"campaign-v1-mlb/snap/m-surch-3dbf467", image:"img", docs:29357141, expected:29357141, count_match:true, data_loss_docs:0, failed_subchunks:0, bytes:2, snapshot_wall_s:0.2, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], indexing:{engine:"surch-baseline", docs:29357141, expected:29357141, data_loss_docs:0, failed_subchunks:0, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], wall_s:0.2, docs_per_s:100}}' \
  > "$FS10B4/snap/parts/m-build-base.json"
if bash "$B/supervise-m.sh" --stage=0 --build-slots=m-build-cand,m-build-base --prefix=campaign-v1-mlb --source "local:$FS10B4" --out "$W/sup0-b4" \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --max-wait-s=10 > "$W/sup0-b4.log" 2>&1 \
   && jq -e '.verdict == "FAIL" and (.builders[] | select(.slot=="m-build-cand") | .verdict == "FAIL" and .bulk_ok == false and .data_loss_docs == 41 and .failed_subchunks == 1)' "$FS10B4/snap/snap-manifest.json" >/dev/null \
   && grep -q 'ERROR: Stage 0 builder verdict=FAIL' "$W/sup0-b4.log" \
   && grep -q 'data_loss_docs:41' "$W/sup0-b4.log" \
   && grep -q 'FAIL (count_mismatch:29357100!=29357141,failed_subchunks:1,data_loss_docs:41)' "$W/sup0-b4/destroy-order-m-fleet.md"; then
  ok "cas 10b4 : supervise-m.sh stage 0 affiche verdict=FAIL et les raisons dans snap-manifest, log et destroy-order"
else
  fail "cas 10b4 : supervise-m.sh verdict=FAIL ($(cat "$W/sup0-b4.log" 2>/dev/null || true))"
fi

# 10b5. supervise-m.sh Stage 0 propagates lot C / lot B display labels to snap-manifest, logs, and destroy-order
FS10B5="$W/fake-s3-s0-labels"
mkdir -p "$FS10B5/results" "$FS10B5/sync" "$FS10B5/snap/parts" "$W/sup0-b5"
make_slot_done "$FS10B5" m-build-cand DONE
make_slot_done "$FS10B5" m-build-base DONE
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mlc", slot:"m-build-cand", engine:"surch-candidate", snap_subdir:"m-surch-ee3a54b", snap_name:"snap-m-surch-ee3a54b", base_path:"campaign-v1-mlc/snap/m-surch-ee3a54b", image:"img-c", docs:29357141, expected:29357141, count_match:true, data_loss_docs:0, failed_subchunks:0, bytes:2, snapshot_wall_s:0.2, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], indexing:{engine:"surch-candidate", docs:29357141, expected:29357141, ok:true, bulk_ok:true, verdict:"PASS", wall_s:0.2, docs_per_s:100}}' \
  > "$FS10B5/snap/parts/m-build-cand.json"
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mlc", slot:"m-build-base", engine:"surch-baseline", snap_subdir:"m-surch-36a7ea8", snap_name:"snap-m-surch-36a7ea8", base_path:"campaign-v1-mlc/snap/m-surch-36a7ea8", image:"img-b", docs:29357141, expected:29357141, count_match:true, data_loss_docs:0, failed_subchunks:0, bytes:2, snapshot_wall_s:0.2, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], indexing:{engine:"surch-baseline", docs:29357141, expected:29357141, ok:true, bulk_ok:true, verdict:"PASS", wall_s:0.2, docs_per_s:100}}' \
  > "$FS10B5/snap/parts/m-build-base.json"
if bash "$B/supervise-m.sh" --stage=0 --build-slots=m-build-cand,m-build-base --cand-label="lot C" --base-label="lot B" \
   --prefix=campaign-v1-mlc --source "local:$FS10B5" --out "$W/sup0-b5" \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --max-wait-s=10 > "$W/sup0-b5.log" 2>&1 \
   && jq -e '(.builders[] | select(.slot=="m-build-cand") | .display_label == "lot C") and (.builders[] | select(.slot=="m-build-base") | .display_label == "lot B")' "$FS10B5/snap/snap-manifest.json" >/dev/null \
   && grep -q 'builder m-build-cand (lot C):' "$W/sup0-b5.log" \
   && grep -q 'builder m-build-base (lot B):' "$W/sup0-b5.log" \
   && grep -q '`m-build-cand (lot C)`' "$W/sup0-b5/destroy-order-m-fleet.md" \
   && grep -q '`m-build-base (lot B)`' "$W/sup0-b5/destroy-order-m-fleet.md"; then
  ok "cas 10b5 : supervise-m.sh stage 0 affiche les labels lot C / lot B dans snap-manifest, log et destroy-order"
else
  fail "cas 10b5 : supervise-m.sh labels ($(cat "$W/sup0-b5.log" 2>/dev/null || true))"
fi

# 10b6. supervise-m.sh Stage 0 with M3 scaling slots m-build-w1,m-build-w8,m-build-w30 and default labels M3 1w/8w/30w
FS10B6="$W/fake-s3-s0-mm3"
mkdir -p "$FS10B6/results" "$FS10B6/sync" "$FS10B6/snap/parts" "$W/sup0-b6"
make_slot_done "$FS10B6" m-build-w1 PARTIAL
make_slot_done "$FS10B6" m-build-w8 DONE
make_slot_done "$FS10B6" m-build-w30 PARTIAL
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mm3", slot:"m-build-w1", engine:"surch-w1", snap_subdir:"m-surch-ee3a54b-w1", snap_name:"snap-m-surch-ee3a54b-w1", base_path:"campaign-v1-mm3/snap/m-surch-ee3a54b-w1", image:"img-c", docs:24000000, expected:29357141, count_match:false, data_loss_docs:0, failed_subchunks:0, bytes:2, snapshot_wall_s:0.2, ok:false, bulk_ok:false, verdict:"FAIL", bulk_fail_reasons:["dataprep_timeout"], indexing:{engine:"surch-w1", docs:24000000, expected:29357141, ok:false, bulk_ok:false, verdict:"FAIL", wall_s:2700, docs_per_s:8888.9}}' \
  > "$FS10B6/snap/parts/m-build-w1.json"
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mm3", slot:"m-build-w8", engine:"surch-w8", snap_subdir:"m-surch-ee3a54b-w8", snap_name:"snap-m-surch-ee3a54b-w8", base_path:"campaign-v1-mm3/snap/m-surch-ee3a54b-w8", image:"img-c", docs:29357141, expected:29357141, count_match:true, data_loss_docs:0, failed_subchunks:0, bytes:2, snapshot_wall_s:0.2, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], indexing:{engine:"surch-w8", docs:29357141, expected:29357141, ok:true, bulk_ok:true, verdict:"PASS", wall_s:1800, docs_per_s:16309.5}}' \
  > "$FS10B6/snap/parts/m-build-w8.json"
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mm3", slot:"m-build-w30", engine:"surch-w30", snap_subdir:"m-surch-ee3a54b-w30", snap_name:"snap-m-surch-ee3a54b-w30", base_path:"campaign-v1-mm3/snap/m-surch-ee3a54b-w30", image:"img-c", docs:26000000, expected:29357141, count_match:false, data_loss_docs:500, failed_subchunks:12, bytes:2, snapshot_wall_s:0.2, ok:false, bulk_ok:false, verdict:"FAIL", bulk_fail_reasons:["failed_subchunks:12"], indexing:{engine:"surch-w30", docs:26000000, expected:29357141, ok:false, bulk_ok:false, verdict:"FAIL", wall_s:2700, docs_per_s:9629.6}}' \
  > "$FS10B6/snap/parts/m-build-w30.json"
if bash "$B/supervise-m.sh" --stage=0 --build-slots=m-build-w1,m-build-w8,m-build-w30 \
   --prefix=campaign-v1-mm3 --source "local:$FS10B6" --out "$W/sup0-b6" \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --max-wait-s=10 > "$W/sup0-b6.log" 2>&1 \
   && jq -e '(.builders | length == 3)
      and (.builders[] | select(.slot=="m-build-w1") | .display_label == "M3 1w")
      and (.builders[] | select(.slot=="m-build-w8") | .display_label == "M3 8w")
      and (.builders[] | select(.slot=="m-build-w30") | .display_label == "M3 30w")' "$FS10B6/snap/snap-manifest.json" >/dev/null \
   && grep -q 'builder m-build-w1 (M3 1w):' "$W/sup0-b6.log" \
   && grep -q 'builder m-build-w8 (M3 8w):' "$W/sup0-b6.log" \
   && grep -q 'builder m-build-w30 (M3 30w):' "$W/sup0-b6.log" \
   && grep -q '`m-build-w1 (M3 1w)`' "$W/sup0-b6/destroy-order-m-fleet.md" \
   && grep -q '`m-build-w8 (M3 8w)`' "$W/sup0-b6/destroy-order-m-fleet.md" \
   && grep -q '`m-build-w30 (M3 30w)`' "$W/sup0-b6/destroy-order-m-fleet.md"; then
  ok "cas 10b6 : supervise-m.sh stage 0 supporte m-build-w1/w8/w30 et les labels M3 1w/8w/30w"
else
  fail "cas 10b6 : supervise-m.sh M3 slots ($(cat "$W/sup0-b6.log" 2>/dev/null || true))"
fi

# 10b7. supervise-m.sh Stage 0 projette http_429_count / ooops_count / connection_timeouts
# au niveau builders[] pour ES et surch (gate-0.2 B), compteurs non nuls des deux côtés.
# Forme réelle des parts : les trois compteurs vivent dans indexing (dp_meta), pas au top level.
FS10B7="$W/fake-s3-s0-counters"
mkdir -p "$FS10B7/results" "$FS10B7/sync" "$FS10B7/snap/parts" "$W/sup0-b7"
make_slot_done "$FS10B7" m-build-es DONE
make_slot_done "$FS10B7" m-build-cand DONE
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mb7", slot:"m-build-es", engine:"es", snap_subdir:"m-es", snap_name:"snap-m-es", base_path:"campaign-v1-mb7/snap/m-es", image:"img-es", docs:29357141, expected:29357141, count_match:true, data_loss_docs:159812, dedup_docs:159812, failed_subchunks:0, bytes:2, snapshot_wall_s:0.2, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], indexing:{engine:"es", docs:29357141, expected:29357141, http_429_count:11, ooops_count:2, connection_timeouts:1, failed_subchunks:0, data_loss_docs:159812, dedup_docs:159812, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], wall_s:100.0, docs_per_s:100}}' \
  > "$FS10B7/snap/parts/m-build-es.json"
jq -nc '{schema:"campaign-v1/snap-manifest-part", prefix:"campaign-v1-mb7", slot:"m-build-cand", engine:"surch-candidate", snap_subdir:"m-surch-x", snap_name:"snap-m-surch-x", base_path:"campaign-v1-mb7/snap/m-surch-x", image:"img-cand", docs:29357141, expected:29357141, count_match:true, data_loss_docs:159812, dedup_docs:159812, failed_subchunks:0, bytes:2, snapshot_wall_s:0.2, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], indexing:{engine:"surch-candidate", docs:29357141, expected:29357141, http_429_count:23, ooops_count:7, connection_timeouts:4, failed_subchunks:0, data_loss_docs:159812, dedup_docs:159812, ok:true, bulk_ok:true, verdict:"PASS", bulk_fail_reasons:[], wall_s:90.0, docs_per_s:100}}' \
  > "$FS10B7/snap/parts/m-build-cand.json"
if bash "$B/supervise-m.sh" --stage=0 --build-slots=m-build-es,m-build-cand --prefix=campaign-v1-mb7 --source "local:$FS10B7" --out "$W/sup0-b7" \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --max-wait-s=10 > "$W/sup0-b7.log" 2>&1 \
   && jq -e '(.builders[] | select(.slot=="m-build-es") | .http_429_count == 11 and .ooops_count == 2 and .connection_timeouts == 1)
         and (.builders[] | select(.slot=="m-build-cand") | .http_429_count == 23 and .ooops_count == 7 and .connection_timeouts == 4)' "$FS10B7/snap/snap-manifest.json" >/dev/null; then
  ok "cas 10b7 : supervise-m.sh stage 0 projette les compteurs 429/ooops/timeouts builders[] pour ES et surch"
else
  fail "cas 10b7 : supervise-m.sh compteurs builders[] ($(cat "$W/sup0-b7.log" 2>/dev/null || true))"
fi

# 10c. supervise-m.sh Stage 1: parallel SSH key push via stdin + atomic rename + READY->GO + local report + batched destroy order
FS10C="$W/fake-s3-s1"
mkdir -p "$FS10C/results" "$FS10C/sync" "$W/drops" "$W/sup1"
KEY10="$W/test-replay.key"
printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n' > "$KEY10"
chmod 600 "$KEY10"
HOSTS10="$W/hosts.json"
jq -nc '{
  "m-es":{"ip":"10.0.0.1","user":"ubuntu","host":"bench-engine-2026-12-m-es"},
  "m-cand-a":{"ip":"10.0.0.2","user":"ubuntu","host":"bench-engine-2026-12-m-cand-a"},
  "m-cand-b":{"ip":"10.0.0.3","user":"ubuntu","host":"bench-engine-2026-12-m-cand-b"},
  "m-base":{"ip":"10.0.0.4","user":"ubuntu","host":"bench-engine-2026-12-m-base"},
  "m-g1":{"ip":"10.0.0.5","user":"ubuntu","host":"bench-engine-2026-12-m-g1"}
}' > "$HOSTS10"
for s in m-es m-cand-a m-cand-b m-base m-g1; do
  mkdir -p -m 700 "$W/drops/replay-drop.$s"
done
# Fake SSH: checks key is NOT in argv, returns REPLAY_KEY_WAITING on journalctl call, receives stdin on drop call.
FAKE_SSH="$W/fake-ssh.sh"
cat > "$FAKE_SSH" <<EOF
#!/usr/bin/env bash
set -eu
for a in "\$@"; do
  case "\$a" in *0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef*) echo "KEY IN ARGV" >&2; exit 99 ;; esac
done
target="" cmd=""
for a in "\$@"; do cmd="\$a"; done
for a in "\$@"; do case "\$a" in ubuntu@*) target="\$a" ;; esac; done
case "\$target" in
  ubuntu@10.0.0.1) s=m-es ;; ubuntu@10.0.0.2) s=m-cand-a ;; ubuntu@10.0.0.3) s=m-cand-b ;;
  ubuntu@10.0.0.4) s=m-base ;; ubuntu@10.0.0.5) s=m-g1 ;; *) exit 2 ;;
esac
case "\$cmd" in
  journalctl*) printf 'REPLAY_KEY_WAITING path=%s/replay-drop.%s\n' "$W/drops" "\$s" ;;
  *) bash -c "\$cmd" ;;
esac
EOF
chmod +x "$FAKE_SSH"
FAKE_REP="$W/fake-report.sh"
cat > "$FAKE_REP" <<EOF
#!/usr/bin/env bash
set -eu
out_json="" out_md=""
printf '%s\n' "\$@" > "$W/sup1-report-args.txt"
prev=""
for a in "\$@"; do
  case "\$prev" in
    --abba-candidate) cp -f "\$a" "$W/got-abba-p1.ndjson" ;;
    --abba-baseline) cp -f "\$a" "$W/got-abba-p2.ndjson" ;;
    --abba-baseline-2) cp -f "\$a" "$W/got-abba-p3.ndjson" ;;
    --abba-candidate-2) cp -f "\$a" "$W/got-abba-p4.ndjson" ;;
  esac
  prev="\$a"
done
while [ \$# -gt 0 ]; do
  case "\$1" in --out-json) out_json=\$2; shift 2 ;; --out-md) out_md=\$2; shift 2 ;; *) shift ;; esac
done
printf '{"ok":true,"args":true}\n' > "\$out_json"
printf '# Report\n' > "\$out_md"
EOF
chmod +x "$FAKE_REP"

for s in m-es m-cand-a m-cand-b m-base; do
  mkdir -p "$FS10C/results/$s"
  jq -nc --arg s "$s" '{marker:"READY", slot:$s}' > "$FS10C/results/$s/READY.json"
  make_slot_done "$FS10C" "$s" DONE "bench-engine-2026-12-$s" "per-req-hashes.ndjson" '{"seq":1,"status":200}'
done
# Seed m-g1 with R1b and all 4 ABBA hash archives (F1)
G1_STAGE="$W/mk-g1-stage"
mkdir -p "$G1_STAGE" "$FS10C/results/m-g1"
printf 'ok\n' > "$G1_STAGE/versions.txt"
for g1f in "per-req-hashes-g1-es.ndjson|g1-es" \
           "per-req-hashes-g1-surch-candidate.ndjson|g1-cand" \
           "per-req-hashes-g1-surch-baseline.ndjson|g1-base" \
           "per-req-hashes-abba-p1-surch-candidate.ndjson|abba-p1" \
           "per-req-hashes-abba-p2-surch-baseline.ndjson|abba-p2" \
           "per-req-hashes-abba-p3-surch-baseline.ndjson|abba-p3" \
           "per-req-hashes-abba-p4-surch-candidate.ndjson|abba-p4"; do
  IFS='|' read -r fname tag <<< "$g1f"
  printf '{"pass":"%s","status":200}\n' "$tag" | zstd -q -f -o "$G1_STAGE/$fname.zst"
done
tar --zstd -cf "$FS10C/results/m-g1/run-m-g1.tar.zst" -C "$G1_STAGE" .
(cd "$FS10C/results/m-g1" && sha256sum run-m-g1.tar.zst > run-m-g1.tar.zst.sha256)
g1_sha=$(awk '{print $1}' "$FS10C/results/m-g1/run-m-g1.tar.zst.sha256")
g1_bytes=$(stat -c %s "$FS10C/results/m-g1/run-m-g1.tar.zst")
jq -nc --arg sha "$g1_sha" --argjson b "$g1_bytes" \
  '{marker:"DONE", role:"j", slot:"m-g1", runId:"run-m-g1", at:"2026-12-20T12:00:00Z", host:"bench-engine-2026-12-m-g1", reason:"ok", evidence_complete:true, archive:{file:"run-m-g1.tar.zst", sha256:$sha, bytes:$b}}' \
  > "$FS10C/results/m-g1/DONE.json"
rm -rf "$G1_STAGE"

if SUPERVISE_ALLOW_DROP_PREFIX="$W/drops" SUPERVISE_SSH_CMD="$FAKE_SSH" SUPERVISE_REPORT_CMD="$FAKE_REP" \
   bash "$B/supervise-m.sh" --stage=1 --source "local:$FS10C" --out "$W/sup1" \
   --hosts-file "$HOSTS10" --key-file "$KEY10" \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --go-lead-s=0 --max-wait-s=15 > "$W/sup1.log" 2>&1 \
   && [ -s "$FS10C/sync/GO.json" ] \
   && jq -e '(.slots | length == 4) and .marker == "GO"' "$FS10C/sync/GO.json" >/dev/null \
   && [ -s "$W/sup1/summary.json" ] && [ -s "$W/sup1/summary.md" ] \
   && [ -s "$W/sup1/destroy-order-m-fleet.md" ] \
   && ! grep -q '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' "$W/sup1.log"; then
  keys_ok=1
  for s in m-es m-cand-a m-cand-b m-base m-g1; do
    [ "$(stat -c %a "$W/drops/replay-drop.$s/replay.key" 2>/dev/null)" = 600 ] || keys_ok=0
    [ "$(tr -d '[:space:]' < "$W/drops/replay-drop.$s/replay.key" 2>/dev/null)" = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" ] || keys_ok=0
  done
  [ "$keys_ok" = 1 ] \
    && ok "cas 10c : supervise-m.sh stage 1 SSH stdin push (0600, no argv/log leak), READY->GO, report et ordre groupé" \
    || fail "cas 10c : key files missing or wrong mode"
  if grep -qx -- '--g1-es' "$W/sup1-report-args.txt" \
     && grep -qx -- '--g1-candidate' "$W/sup1-report-args.txt" \
     && grep -qx -- '--g1-baseline' "$W/sup1-report-args.txt" \
     && grep -qx -- '--abba-candidate' "$W/sup1-report-args.txt" \
     && grep -qx -- '--abba-baseline' "$W/sup1-report-args.txt" \
     && grep -qx -- '--abba-baseline-2' "$W/sup1-report-args.txt" \
     && grep -qx -- '--abba-candidate-2' "$W/sup1-report-args.txt" \
     && grep -q '"pass":"abba-p1"' "$W/got-abba-p1.ndjson" \
     && grep -q '"pass":"abba-p2"' "$W/got-abba-p2.ndjson" \
     && grep -q '"pass":"abba-p3"' "$W/got-abba-p3.ndjson" \
     && grep -q '"pass":"abba-p4"' "$W/got-abba-p4.ndjson"; then
    ok "cas 10c-F1 : tous les 4 passages ABBA (p1..p4) et R1b (g1-*) transmis à replay-report"
  else
    fail "cas 10c-F1 : arguments ABBA incomplets ($(cat "$W/sup1-report-args.txt" 2>/dev/null || true))"
  fi
else
  fail "cas 10c : supervise-m.sh stage 1 ($(cat "$W/sup1.log"))"
fi

# 10d. supervise-m.sh late replica fallback (only m-cand-b missing -> GO released for 3 sync VMs)
FS10D="$W/fake-s3-fallback"
mkdir -p "$FS10D/results" "$FS10D/sync" "$W/sup1d"
for s in m-es m-cand-a m-base; do
  mkdir -p "$FS10D/results/$s"
  jq -nc --arg s "$s" '{marker:"READY", slot:$s}' > "$FS10D/results/$s/READY.json"
done
mkdir -p "$FS10D/results/m-cand-b" "$FS10D/results/m-g1"
(
  sleep 2
  for s in m-es m-cand-a m-cand-b m-base m-g1; do
    make_slot_done "$FS10D" "$s" DONE
  done
) &
BG10D=$!
if bash "$B/supervise-m.sh" --stage=1 --source "local:$FS10D" --out "$W/sup1d" --skip-key-push \
   --since "2026-12-20T11:00:00Z" --poll-s=1 --replica-fallback-s=1 --sync-wait-max-s=10 --go-lead-s=0 --max-wait-s=15 > "$W/sup1d.log" 2>&1; then
  wait "$BG10D" || true
  if jq -e '.marker == "GO" and (.slots == ["m-es","m-cand-a","m-base"])' "$FS10D/sync/GO.json" >/dev/null \
     && grep -q 'm-cand-b late' "$W/sup1d.log"; then
    ok "cas 10d : supervise-m.sh late replica fallback (GO pour m-es, m-cand-a, m-base)"
  else
    fail "cas 10d : unexpected GO.json ($(cat "$FS10D/sync/GO.json" 2>/dev/null || true))"
  fi
else
  wait "$BG10D" || true
  fail "cas 10d : supervise-m.sh fallback failed ($(cat "$W/sup1d.log"))"
fi

# 10e. supervise-m.sh mid-run ABORT on m-es PARTIAL + batched destroy order
FS10E="$W/fake-s3-abort"
mkdir -p "$FS10E/results" "$FS10E/sync" "$W/sup1e"
for s in m-es m-cand-a m-cand-b m-base; do
  mkdir -p "$FS10E/results/$s"
  jq -nc --arg s "$s" '{marker:"READY", slot:$s}' > "$FS10E/results/$s/READY.json"
done
make_slot_done "$FS10E" m-es PARTIAL
sup1e_rc=0
bash "$B/supervise-m.sh" --stage=1 --source "local:$FS10E" --out "$W/sup1e" --skip-key-push \
  --since "2026-12-20T11:00:00Z" --poll-s=0 --max-wait-s=10 > "$W/sup1e.log" 2>&1 || sup1e_rc=$?
if [ "$sup1e_rc" -eq 2 ] && [ -s "$FS10E/sync/ABORT.json" ] && grep -q 'Aborted: yes' "$W/sup1e/destroy-order-m-fleet.md"; then
  ok "cas 10e : supervise-m.sh écrit ABORT.json et ordre groupé sur échec critique (m-es PARTIAL)"
else
  fail "cas 10e : abort check failed rc=$sup1e_rc ($(cat "$W/sup1e.log"))"
fi

# 10f. F1 warning when only partial ABBA passes (p1+p2) are collected from m-g1
FS10F="$W/fake-s3-abba-partial"
mkdir -p "$FS10F/results/m-g1" "$FS10F/sync" "$W/sup1f"
for s in m-es m-cand-a m-cand-b m-base; do
  mkdir -p "$FS10F/results/$s"
  jq -nc --arg s "$s" '{marker:"READY", slot:$s}' > "$FS10F/results/$s/READY.json"
  make_slot_done "$FS10F" "$s" DONE "bench-engine-2026-12-$s" "per-req-hashes.ndjson" '{"seq":1,"status":200}'
done
G1_PART="$W/mk-g1-part"
mkdir -p "$G1_PART"
printf '{"pass":"abba-p1"}\n' | zstd -q -f -o "$G1_PART/per-req-hashes-abba-p1-surch-candidate.ndjson.zst"
printf '{"pass":"abba-p2"}\n' | zstd -q -f -o "$G1_PART/per-req-hashes-abba-p2-surch-baseline.ndjson.zst"
tar --zstd -cf "$FS10F/results/m-g1/run-m-g1.tar.zst" -C "$G1_PART" .
(cd "$FS10F/results/m-g1" && sha256sum run-m-g1.tar.zst > run-m-g1.tar.zst.sha256)
g1p_sha=$(awk '{print $1}' "$FS10F/results/m-g1/run-m-g1.tar.zst.sha256")
g1p_bytes=$(stat -c %s "$FS10F/results/m-g1/run-m-g1.tar.zst")
jq -nc --arg sha "$g1p_sha" --argjson b "$g1p_bytes" \
  '{marker:"DONE", role:"j", slot:"m-g1", runId:"run-m-g1", at:"2026-12-20T12:00:00Z", host:"bench-engine-2026-12-m-g1", reason:"ok", evidence_complete:true, archive:{file:"run-m-g1.tar.zst", sha256:$sha, bytes:$b}}' \
  > "$FS10F/results/m-g1/DONE.json"
rm -rf "$G1_PART"
if SUPERVISE_REPORT_CMD="$FAKE_REP" bash "$B/supervise-m.sh" --stage=1 --source "local:$FS10F" --out "$W/sup1f" --skip-key-push \
   --since "2026-12-20T11:00:00Z" --poll-s=0 --go-lead-s=0 --max-wait-s=15 > "$W/sup1f.log" 2>&1 \
   && grep -q 'WARNING: incomplete ABBA set collected from m-g1 (2/4 passes)' "$W/sup1f.log"; then
  ok "cas 10f-F1 : avertissement si seulement 2/4 passages ABBA collectés"
else
  fail "cas 10f-F1 : partial ABBA warning missing ($(cat "$W/sup1f.log"))"
fi

if [ "$RC" -eq 0 ]; then
  printf 'PASS collect.test.sh (%s)\n' "$W"
else
  printf 'FAIL collect.test.sh — voir %s\n' "$W"
fi
exit "$RC"
