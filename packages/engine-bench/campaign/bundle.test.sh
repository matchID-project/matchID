#!/usr/bin/env bash
# bundle.test.sh — recette de bundle.sh après la revue globale (R3, R4, R6, R19).
# Référence : tmp/studies/es-to-rust/global-campaign-v1-review.md.
#
#   ./bundle.test.sh
#
# Le bundle complet demande des images (docker save) et un bucket : il n'est
# donc pas rejoué ici (B13). Ce qui est vérifié est ce que la revue a changé et
# ce qui casse silencieusement : la séparation des deux commits surch (R19),
# l'absence de `*.py` dans le sous-ensemble surch (R19), l'env surch inscrit sous
# ses noms de conteneur avec son statut (R19), l'outillage poussé par le bucket
# (R4), le plan d'images et son `--require` (R3), le scan de secrets (R6).
# La fonction `surch_env_json` est EXTRAITE puis exécutée : c'est la même source.
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/.
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
BUNDLE_SH=$B/bundle.sh
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-bundle}
RC=0
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
log() { printf '[bundle.test] %s\n' "$*"; }

rm -rf "$W"
mkdir -p "$W"

bash -n "$BUNDLE_SH" && ok "bash -n bundle.sh" || fail "bash -n bundle.sh"

# ---- R19 : deux commits distincts -----------------------------------------
log "R19 : commit de l'image et commit du harnais"
img=$(grep -o 'SURCH_IMAGE_COMMIT:-[0-9a-f]*' "$BUNDLE_SH" | sed 's/.*:-//')
har=$(grep -o 'SURCH_HARNESS_COMMIT:-[0-9a-f]*' "$BUNDLE_SH" | sed 's/.*:-//')
[ "${#img}" -eq 40 ] && ok "SURCH_IMAGE_COMMIT épinglé (${img:0:7})" || fail "SURCH_IMAGE_COMMIT absent"
[ "${#har}" -eq 40 ] && ok "SURCH_HARNESS_COMMIT épinglé (${har:0:7})" || fail "SURCH_HARNESS_COMMIT absent"
[ -n "$img" ] && [ "$img" != "$har" ] && ok "les deux commits diffèrent (le harnais n'est plus l'image)" \
  || fail "un seul commit pour l'image et le harnais (défaut R19)"
case "$img" in 4a578ce*) ok "image au commit candidat 4a578ce (addendum-image-25eca75, section du 2026-12-07)" ;; *) fail "image $img" ;; esac
grep -q 'SURCH_DIGEST=${SURCH_DIGEST:-sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad}' "$BUNDLE_SH" \
  && ok "digest candidat e6d4355b épinglé" || fail "digest candidat absent de bundle.sh"
case "$har" in d209516*) ok "harnais au commit de l'addendum d209516" ;; *) fail "harnais $har" ;; esac
grep -q 'harnessCommit: \$surchHarnessCommit' "$BUNDLE_SH" && ok "manifeste : surch.harnessCommit" || fail "manifeste sans harnessCommit"
grep -q 'imageCommit: \$surchImageCommit' "$BUNDLE_SH" && ok "manifeste : surch.imageCommit" || fail "manifeste sans imageCommit"

# ---- R19 : sous-ensemble surch sans Python -------------------------------
log "R19 : *.py exclu du sous-ensemble surch"
grep -q "tar -x --exclude='\*\.py'" "$BUNDLE_SH" && ok "extraction sans *.py" || fail "pas d'exclusion *.py"
grep -q "find \"\$BUNDLE/inputs/surch\" -name '\*\.py'" "$BUNDLE_SH" && ok "contrôle après extraction" || fail "aucun contrôle après extraction"
grep -qi 'python' "$BUNDLE_SH" && ok "le motif est expliqué dans le script" || fail "exclusion non documentée"

# ---- R19 : env surch sous noms de conteneur, statut confirmé -------------
log "R19 : env surch inscrit sous ses noms de conteneur"
sed -n '/^surch_env_json() {/,/^}/p' "$BUNDLE_SH" > "$W/surch_env_json.sh"
[ -s "$W/surch_env_json.sh" ] && ok "surch_env_json extraite" || fail "surch_env_json introuvable"
SURCH_ENV_FILE= bash -c 'set -uo pipefail; die() { echo "FAIL: $*" >&2; exit 1; }; SURCH_ENV_FILE=""; . "$1"; surch_env_json' _ "$W/surch_env_json.sh" > "$W/env.json" 2>"$W/env.err"
if [ -s "$W/env.json" ]; then
  ok "surch_env_json produit du JSON"
  jq -e '.status == "confirmed by surch (addendum)"' "$W/env.json" >/dev/null 2>&1 \
    && ok "statut « confirmed by surch (addendum) »" || fail "statut : $(jq -r '.status' "$W/env.json" 2>/dev/null)"
  for v in SURCH_DATA_DIR SURCH_POSTINGS_DISK SURCH_SOURCE_COMPRESS SURCH_ELASTIC_PRODUCT_COMPAT SURCH_PORT; do
    jq -e --arg v "$v" '.values | has($v)' "$W/env.json" >/dev/null 2>&1 \
      && ok "nom de conteneur $v" || fail "$v absent de l'env surch"
  done
  jq -e '.values.SURCH_POSTINGS_DISK == "1" and .values.SURCH_SOURCE_COMPRESS == "1"' "$W/env.json" >/dev/null 2>&1 \
    && ok "valeurs validées (postings disque, sources compressées)" || fail "valeurs : $(jq -c '.values' "$W/env.json" 2>/dev/null)"
  jq -e '.values | has("POSTINGS_DISK") | not' "$W/env.json" >/dev/null 2>&1 \
    && ok "plus de nom de variable de harnais (POSTINGS_DISK)" || fail "POSTINGS_DISK (nom de harnais) encore présent"
else
  fail "surch_env_json n'a rien produit : $(cat "$W/env.err" 2>/dev/null)"
fi

# ---- R4 : l'outillage part par le bucket ---------------------------------
log "R4 : outillage téléchargé par la VM depuis le bucket"
grep -q 'toolchain.tar.zst' "$BUNDLE_SH" && ok "objet toolchain.tar.zst" || fail "toolchain.tar.zst absent"
grep -q '\$S3_PREFIX/toolchain.tar.zst' "$BUNDLE_SH" && ok "clé S3 sous \$S3_PREFIX" || fail "clé S3 absente"
grep -q 'payload_remote' "$BUNDLE_SH" && ok "taille distante contrôlée après poussée" || fail "aucun contrôle de la poussée"

# ---- R3 : plan d'images, rôles, --require --------------------------------
log "R3 : plan d'images avec identité d'archive"
grep -qF 'info=$(node "$B/image-digests.mjs" "$file")' "$BUNDLE_SH" && ok "archive lue par image-digests.mjs" || fail "pas d'identité d'archive par image"
grep -q 'config_digest' "$BUNDLE_SH" && ok "config_digest inscrit" || fail "config_digest absent"
grep -q 'diff_ids' "$BUNDLE_SH" && ok "diff_ids inscrits (contenu des couches)" || fail "diff_ids absents"
grep -q 'docker save --platform linux/amd64' "$BUNDLE_SH" && ok "docker save --platform linux/amd64" || fail "plateforme non figée"
grep -q 'REQUIRE=${REQUIRE:-a,b}' "$BUNDLE_SH" && ok "rôles exigés par défaut a,b" || fail "REQUIRE par défaut absent"
grep -q 'roles_intersect' "$BUNDLE_SH" && ok "filtrage des images par rôle" || fail "pas de filtrage par rôle"
grep -q 'die "images exigées par --require=' "$BUNDLE_SH" && ok "image exigée absente → sortie 1" || fail "image absente non bloquante"
grep -q -- '--require-images="\$VERIFY_ROLE"' "$BUNDLE_SH" && ok "manifest-verify reçoit --require-images" || fail "--require-images non transmis"

# ---- R6 : scan de secrets -------------------------------------------------
log "R6 : scan des sorties du bundle"
grep -q 'ACCESS_KEY_ID' "$BUNDLE_SH" && ok "ACCESS_KEY_ID dans le motif (R6)" || fail "ACCESS_KEY_ID absent du motif"
grep -q 'scan_secret_values' "$BUNDLE_SH" && ok "couche « valeurs vivantes » présente" || fail "scan par valeurs absent"
grep -q 'grep -rIl -E "$SECRET_RE"' "$BUNDLE_SH" && ok "couche « motifs de noms » présente" || fail "scan par noms absent"

# ---- exécution réelle de bundle.sh (W1-12, R19, R3) ------------------------
# Le bundle complet demande les 8 images (`docker save`) et le réseau : il
# n'est donc pas rejoué (B13). Ce qui l'est, c'est le chemin complet restant :
# scripts, matchID, surch (git archive), oracle, manifeste, scan de secrets,
# manifest-verify. C'est ce chemin qui porte la correction W1-12.
log "exécution : bundle.sh --skip-images --skip-toolchain --skip-corpus --no-upload"
W2=$W/exec
BC=$W2/cache
BUNDLE_PREV=$W2/bundle
mkdir -p "$BC"
# fix3 : un oracle factice, fourni par la recette. La version précédente prenait
# le vrai binaire dans le cache du banc : le cache supprimé, la recette tombait
# pour une raison qui n'a rien à voir avec bundle.sh.
ORACLE_FAKE=$W2/b1_oracle
printf '#!/usr/bin/env bash\necho "b1_oracle factice (bundle.test.sh)"\n' > "$ORACLE_FAKE"
chmod 755 "$ORACLE_FAKE"
# exec-rehearsal (R9) : l'attestation d'oracle-build.sh, à côté du binaire.
jq -n --arg sha "$(sha256sum "$ORACLE_FAKE" | cut -d' ' -f1)" \
  '{schema:"bench.oracle-patch.v1", search_timeout_s:120, binary_sha256:$sha}' > "$W2/b1_oracle.patch.json"
BENCH_CACHE=$BC BUNDLE=$BUNDLE_PREV ORACLE=$ORACLE_FAKE \
  timeout 280 "$BUNDLE_SH" --skip-images --skip-toolchain --skip-corpus --no-upload --require=a \
  > "$W2/run1.log" 2>&1
if [ $? -eq 0 ]; then ok "bundle.sh s'exécute (images, outillage et corpus sautés)"; else fail "bundle.sh : $(tail -3 "$W2/run1.log")"; fi
[ -s "$BUNDLE_PREV/manifest.json" ] && ok "manifeste produit" || fail "manifeste absent"
# exec-rehearsal (L2) : disposition de la VM B — run-b.sh lancé depuis
# inputs/scripts/ doit y trouver stack.sh et la pile externe de stack.sh.
[ -s "$BUNDLE_PREV/inputs/scripts/campaign/compose.ext.yml" ] && [ -s "$BUNDLE_PREV/inputs/scripts/stack.sh" ] \
  && jq -e '.files | any(.path == "scripts/campaign/compose.ext.yml")' "$BUNDLE_PREV/manifest.json" >/dev/null 2>&1 \
  && ok "bundle : scripts/campaign/compose.ext.yml présent et empreinté (stack.sh ext-up sur la VM B)" \
  || fail "bundle : compose.ext.yml absent de scripts/campaign/"
[ -s "$BUNDLE_PREV/inputs/scripts/expected-files-b.txt" ] \
  && jq -e '.files | any(.path == "scripts/expected-files-b.txt")' "$BUNDLE_PREV/manifest.json" >/dev/null 2>&1 \
  && ok "bundle : scripts/expected-files-b.txt présent et empreinté (contrôle DONE/PARTIAL de la VM B)" \
  || fail "bundle : expected-files-b.txt absent"
[ -x "$BUNDLE_PREV/inputs/scripts/stack.sh" ] && [ -s "$BUNDLE_PREV/inputs/scripts/oracle-ties.mjs" ] \
  && ok "bundle : stack.sh exécutable (755), oracle-ties.mjs présent" || fail "bundle : stack.sh non exécutable ou oracle-ties.mjs absent"
eb=$(bash -c 'B=$1; '"$(grep -A5 '^if \[ -s "\$B/../stack.sh" \]; then' "$B/run-b.sh")"'; printf "%s" "$ENGINE_BENCH"' _ "$BUNDLE_PREV/inputs/scripts")
[ "$eb" = "$BUNDLE_PREV/inputs/scripts" ] && [ -s "$eb/stack.sh" ] && [ -s "$eb/replay.mjs" ] && [ -s "$eb/compare.mjs" ] \
  && ok "run-b.sh dans le bundle : ENGINE_BENCH = inputs/scripts (stack.sh, replay.mjs, compare.mjs trouvés)" \
  || fail "ENGINE_BENCH dans le bundle : '$eb'"
eb2=$(bash -c 'B=$1; '"$(grep -A5 '^if \[ -s "\$B/../stack.sh" \]; then' "$B/run-b.sh")"'; printf "%s" "$ENGINE_BENCH"' _ "$B")
[ "$eb2" = "$(cd "$B/.." && pwd)" ] && ok "run-b.sh dans le dépôt : ENGINE_BENCH = packages/engine-bench (inchangé)" \
  || fail "ENGINE_BENCH dans le dépôt : '$eb2'"
cmp -s "$W2/b1_oracle.patch.json" "$BUNDLE_PREV/inputs/oracle/b1_oracle.patch.json" \
  && jq -e '.files | any(.path == "oracle/b1_oracle.patch.json" or .path == "inputs/oracle/b1_oracle.patch.json")' "$BUNDLE_PREV/manifest.json" >/dev/null 2>&1 \
  && ok "attestation d'oracle embarquée à côté du binaire et empreintée (R9)" \
  || fail "attestation d'oracle : $(ls "$BUNDLE_PREV/inputs/oracle" 2>/dev/null | tr '\n' ' ') / $(jq -c '[.files[].path | select(test("oracle"))]' "$BUNDLE_PREV/manifest.json" 2>/dev/null)"
jq -e '.surch.imageCommit == "4a578ce48d089e908959acb196cd06e659dc34cd"' "$BUNDLE_PREV/manifest.json" >/dev/null 2>&1 \
  && ok "manifeste : imageCommit = 4a578ce" || fail "imageCommit : $(jq -r '.surch.imageCommit' "$BUNDLE_PREV/manifest.json" 2>/dev/null)"
jq -e '.surch.pinnedDigest == "sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad"
       and .surch.tag == "campaign-v1/surch:sha-4a578ce"
       and .surch.image == "ghcr.io/rhanka/surch@sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad"
       and (.surch.env.unset_required == ["SURCH_FUZZY_UNION","SURCH_ORDERED_SORT","SURCH_SOURCE_FETCH_PROFILE"])
       and (.surch.env.values | keys | any(test("^SURCH_(FUZZY_UNION|ORDERED_SORT)")) | not)' \
  "$BUNDLE_PREV/manifest.json" >/dev/null 2>&1 \
  && ok "manifeste : digest épinglé e6d4355b, étiquette sha-4a578ce, bascules exigées absentes" \
  || fail "manifeste surch : $(jq -c '.surch | {tag,image,pinnedDigest,unset:.env.unset_required}' "$BUNDLE_PREV/manifest.json" 2>/dev/null)"
if docker image inspect ghcr.io/rhanka/surch@sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad >/dev/null 2>&1; then
  jq -e '.surch.revisionLabel == "4a578ce48d089e908959acb196cd06e659dc34cd"' "$BUNDLE_PREV/manifest.json" >/dev/null 2>&1 \
    && ok "révision OCI de l'image locale e6d4355b lue = 4a578ce (digest et commit cohérents)" \
    || fail "revisionLabel : $(jq -r '.surch.revisionLabel' "$BUNDLE_PREV/manifest.json" 2>/dev/null)"
else
  printf 'skip   image e6d4355b absente du magasin local : contrôle de révision non exécuté\n'
fi
jq -e '.surch.harnessCommit == "d209516bf63a5aee64b46b669856eecbe0767596"' "$BUNDLE_PREV/manifest.json" >/dev/null 2>&1 \
  && ok "manifeste : harnessCommit = d209516" || fail "harnessCommit : $(jq -r '.surch.harnessCommit' "$BUNDLE_PREV/manifest.json" 2>/dev/null)"
n_files=$(jq -r '.files | length' "$BUNDLE_PREV/manifest.json" 2>/dev/null)
[ "${n_files:-0}" -gt 50 ] && ok "manifeste : $n_files fichiers empreintés" || fail "manifeste : $n_files fichiers"
[ -s "$BUNDLE_PREV/user-data-a.sh" ] && ok "user-data-a.sh écrit" || fail "user-data-a.sh absent"
# R19 : aucun *.py dans le sous-ensemble surch, et le harnais y est.
if [ -z "$(find "$BUNDLE_PREV/inputs/surch" -name '*.py' 2>/dev/null | head -1)" ]; then
  ok "sous-ensemble surch sans *.py (R19)"
else
  fail "fichier Python dans le bundle : $(find "$BUNDLE_PREV/inputs/surch" -name '*.py' | head -1)"
fi
[ -s "$BUNDLE_PREV/inputs/surch/deploy/bench-local/fair-ab.sh" ] && ok "harnais fair-ab.sh présent" || fail "fair-ab.sh absent du bundle"

# W1-12 : une reconstruction qui échoue ne doit pas détruire la précédente.
# Avant la correction, `rm -rf "$BUNDLE"` passait AVANT le précontrôle des
# images : une station au magasin docker purgé perdait le seul exemplaire des
# tarballs de la passe d'avant.
printf 'garde\n' > "$BUNDLE_PREV/SENTINELLE"
sha_avant=$(sha256sum "$BUNDLE_PREV/manifest.json" | cut -d' ' -f1)
SURCH_SRC=$W2/pas-de-repo BENCH_CACHE=$BC BUNDLE=$BUNDLE_PREV \
  ORACLE=$ORACLE_FAKE \
  timeout 280 "$BUNDLE_SH" --skip-images --skip-toolchain --skip-corpus --no-upload --require=a \
  > "$W2/run2.log" 2>&1
rc2=$?
if [ "$rc2" -ne 0 ]; then ok "bundle.sh échoue proprement sans dépôt surch (sortie $rc2)"; else fail "bundle.sh réussit sans dépôt surch"; fi
grep -q 'dépôt surch introuvable' "$W2/run2.log" && ok "cause de l'échec nommée" || fail "cause de l'échec absente du journal"
[ -e "$BUNDLE_PREV/SENTINELLE" ] && ok "la passe précédente survit à un échec (W1-12)" || fail "bundle précédent détruit par une construction ratée"
sha_apres=$(sha256sum "$BUNDLE_PREV/manifest.json" | cut -d' ' -f1)
[ "$sha_avant" = "$sha_apres" ] && ok "le manifeste publié n'a pas bougé (W1-12)" || fail "manifeste remplacé par une construction ratée"

# fix3 : un commit qui ne correspond pas au digest épinglé est refusé AVANT tout
# `rm` (contrôle exécuté contre l'image locale réelle, sans tirage).
if docker image inspect ghcr.io/rhanka/surch@sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad >/dev/null 2>&1; then
  SURCH_IMAGE_COMMIT=25eca75b96131e1418133ab566fd8ff68e91b8c0 BENCH_CACHE=$BC BUNDLE=$BUNDLE_PREV ORACLE=$ORACLE_FAKE \
    timeout 280 "$BUNDLE_SH" --skip-images --skip-toolchain --skip-corpus --no-upload --require=a > "$W2/run3.log" 2>&1
  rc3=$?
  [ "$rc3" -ne 0 ] && grep -q 'révision OCI 4a578ce48d089e908959acb196cd06e659dc34cd ≠ SURCH_IMAGE_COMMIT 25eca75' "$W2/run3.log" \
    && ok "digest e6d4355b + commit 25eca75 : refusé, cause nommée (sortie $rc3)" \
    || fail "écart digest/commit non refusé (sortie $rc3) : $(tail -2 "$W2/run3.log")"
  [ "$(sha256sum "$BUNDLE_PREV/manifest.json" | cut -d' ' -f1)" = "$sha_avant" ] \
    && ok "le refus n'a rien détruit (manifeste publié inchangé)" || fail "le refus a modifié le bundle publié"
else
  printf 'skip   image e6d4355b absente : refus digest/commit non exécuté\n'
fi
printf '{"SURCH_DATA_DIR":"/data","SURCH_ORDERED_SORT":"0"}\n' > "$W2/env-bascule.json"
BENCH_CACHE=$BC BUNDLE=$BUNDLE_PREV ORACLE=$ORACLE_FAKE \
  timeout 280 "$BUNDLE_SH" --skip-images --skip-toolchain --skip-corpus --no-upload --require=a --surch-env="$W2/env-bascule.json" \
  > "$W2/run4.log" 2>&1
rc4=$?
[ "$rc4" -ne 0 ] && grep -q 'SURCH_ORDERED_SORT\* ou SURCH_SOURCE_FETCH_PROFILE\* : interdit' "$W2/run4.log" \
  && ok "--surch-env qui pose SURCH_ORDERED_SORT : refusé (défauts exigés)" \
  || fail "--surch-env avec bascule accepté (sortie $rc4) : $(tail -2 "$W2/run4.log")"

# exec-rehearsal (R21) : précontrôle des images en échec. Le message donne la
# marche à suivre « docker pull … » en texte ; il ne doit pas l'EXÉCUTER. Une
# cale `docker` en tête de PATH journalise chaque appel, déclare toutes les
# images absentes et refuse tout tirage (pas de réseau).
mkdir -p "$W2/cale-docker"
cat > "$W2/cale-docker/docker" <<'CALE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${CALE_JOURNAL:?}"
case "$1 $2" in
  "image inspect") exit 1 ;;
  "pull "*) exit 1 ;;
esac
exec /usr/bin/env -u CALE_JOURNAL PATH="${CALE_PATH_REEL:?}" docker "$@"
CALE
chmod 755 "$W2/cale-docker/docker"
: > "$W2/cale.journal"
CALE_JOURNAL=$W2/cale.journal CALE_PATH_REEL=$PATH PATH="$W2/cale-docker:$PATH" \
  BENCH_CACHE=$BC BUNDLE=$BUNDLE_PREV ORACLE=$ORACLE_FAKE \
  timeout 280 "$BUNDLE_SH" --skip-toolchain --skip-corpus --no-upload --require=a > "$W2/run-r21.log" 2>&1
rc21=$?
[ "$rc21" -ne 0 ] && grep -q 'absentes du magasin docker ET rien n' "$W2/run-r21.log" \
  && ok "précontrôle : images absentes refusées (sortie $rc21)" || fail "précontrôle non déclenché (sortie $rc21) : $(tail -2 "$W2/run-r21.log")"
if grep -q '^pull' "$W2/cale.journal"; then fail "le message d'erreur a lancé docker pull : $(grep '^pull' "$W2/cale.journal" | head -1)"; else ok "message d'erreur sans docker pull exécuté (R21)"; fi
grep -q 'ou re-tirer par digest (`docker pull ghcr.io/rhanka/surch@sha256:' "$W2/run-r21.log" \
  && ok "marche à suivre « docker pull <ref> » affichée en texte" || fail "marche à suivre absente : $(grep -n 're-tirer' "$W2/run-r21.log")"
[ "$(sha256sum "$BUNDLE_PREV/manifest.json" | cut -d' ' -f1)" = "$sha_avant" ] \
  && ok "R21 : le refus n'a rien détruit" || fail "R21 : bundle publié modifié"

# exec-rehearsal (R9) : une attestation qui ne décrit pas CE binaire n'entre pas.
jq -n '{schema:"bench.oracle-patch.v1", search_timeout_s:120, binary_sha256:"0000"}' > "$W2/attestation-fausse.json"
BENCH_CACHE=$BC BUNDLE=$BUNDLE_PREV ORACLE=$ORACLE_FAKE ORACLE_ATTESTATION=$W2/attestation-fausse.json \
  timeout 280 "$BUNDLE_SH" --skip-images --skip-toolchain --skip-corpus --no-upload --require=a > "$W2/run5.log" 2>&1
rc5=$?
[ "$rc5" -eq 0 ] && [ ! -e "$BUNDLE_PREV/inputs/oracle/b1_oracle.patch.json" ] && grep -q "attestation d'oracle refusée" "$W2/run5.log" \
  && ok "attestation d'un autre binaire : refusée, non embarquée, dit dans le journal" \
  || fail "attestation fausse : sortie $rc5, $(ls "$BUNDLE_PREV/inputs/oracle" 2>/dev/null | tr '\n' ' ')"

# ---- bundle 17 : --with-refs réellement exécuté, puis --reuse ---------------
# La première VM B est morte au préflight : `refs/` absent du bundle. Le chemin
# --with-refs n'avait jamais tourné (et `mv refs.tmp/. refs/` laissait refs/
# vide). On le rejoue ici, avec des référentiels factices.
log "bundle 17 : --with-refs exécuté, puis --reuse d'un bundle publié"
REFS_FAKE=$W2/refs-fake
mkdir -p "$REFS_FAKE"
printf '[{"id":"Q1"}]\n' > "$REFS_FAKE/wikidata.json"
printf '{"75056":"Paris"}\n' > "$REFS_FAKE/communes.json"
printf 'example.invalid\n' > "$REFS_FAKE/disposable-mail.txt"
printf '{"bench@example.invalid":"0000"}\n' > "$REFS_FAKE/userDB.json"
printf 'ne doit pas partir\n' > "$REFS_FAKE/autre.txt"
B16=$W2/bundle16
BENCH_CACHE=$BC BUNDLE=$B16 ORACLE=$ORACLE_FAKE REFS_SRC=$REFS_FAKE \
  timeout 280 "$BUNDLE_SH" --skip-images --skip-toolchain --skip-corpus --no-upload --require=a --with-refs \
  > "$W2/run-refs.log" 2>&1
rcr=$?
[ "$rcr" -eq 0 ] && ok "bundle.sh --with-refs s'exécute" || fail "bundle.sh --with-refs : sortie $rcr, $(tail -3 "$W2/run-refs.log")"
nrefs=0
for r in wikidata.json communes.json disposable-mail.txt userDB.json; do
  if [ -s "$B16/inputs/refs/$r" ] && cmp -s "$REFS_FAKE/$r" "$B16/inputs/refs/$r" \
     && jq -e --arg p "refs/$r" '.files | any(.path == $p and .bytes > 0)' "$B16/manifest.json" >/dev/null 2>&1; then
    nrefs=$((nrefs + 1))
  fi
done
[ "$nrefs" = 4 ] && ok "refs/ : les 4 référentiels copiés et empreintés (chemin VM /srv/bench/in/refs)" \
  || fail "refs/ : $nrefs/4 référentiels copiés et empreintés"
[ ! -e "$B16/inputs/refs.tmp" ] && [ ! -e "$B16/inputs/refs/autre.txt" ] \
  && ok "refs/ : ni refs.tmp/ ni fichier hors liste" || fail "refs/ : refs.tmp ou fichier hors liste présent"
# Fichier vide : refus nommé, rien de publié.
: > "$REFS_FAKE/userDB.json"
BENCH_CACHE=$BC BUNDLE=$W2/bundle-vide ORACLE=$ORACLE_FAKE REFS_SRC=$REFS_FAKE \
  timeout 280 "$BUNDLE_SH" --skip-images --skip-toolchain --skip-corpus --no-upload --require=a --with-refs \
  > "$W2/run-refs-vide.log" 2>&1
rcv=$?
[ "$rcv" -ne 0 ] && grep -q 'référentiel absent ou vide' "$W2/run-refs-vide.log" && [ ! -e "$W2/bundle-vide/manifest.json" ] \
  && ok "référentiel vide : refusé, cause nommée, rien publié" || fail "référentiel vide accepté (sortie $rcv)"
printf '{"bench@example.invalid":"0000"}\n' > "$REFS_FAKE/userDB.json"

# « Bundle publié » à reprendre : B16 sans refs (le défaut de la passe 16),
# complété d'une archive d'image et d'un outillage factices, empreintés.
PREV=$W2/prev16
rm -rf "$PREV"
cp -a "$B16" "$PREV"
rm -rf "$PREV/inputs/refs"
mkdir -p "$PREV/inputs/images"
head -c 4096 /dev/urandom > "$PREV/inputs/images/alpine_3.tar"
head -c 2048 /dev/urandom > "$PREV/toolchain.tar.zst"
img_sha=$(sha256sum "$PREV/inputs/images/alpine_3.tar" | cut -d' ' -f1)
tc_sha=$(sha256sum "$PREV/toolchain.tar.zst" | cut -d' ' -f1)
jq --arg isha "$img_sha" --arg tsha "$tc_sha" '
  .images = [{ref:"alpine:3", tag:"alpine:3", digest:null, id:"sha256:fake", file:"images/alpine_3.tar",
             roles:["a"], bytes:4096, sha256:$isha,
              archive:{layout:"oci", platform:"linux/amd64", config_digest:"sha256:c0", manifest_digest:"sha256:m0", diff_ids:["sha256:d0"]}}]
  | .files = (([.files[] | select(.path | startswith("refs/") | not)] + [{path:"images/alpine_3.tar", bytes:4096, sha256:$isha}]) | sort_by(.path))
  | .payload = {path:"toolchain.tar.zst", bytes:2048, sha256:$tsha}
  | .toolchain = {node:"22.22.1", tsx:"4.23.15", s5cmd:"v2.2.2-fake"}
  | .surch.id = "sha256:surch-id-16" | .backend.id = "sha256:backend-id-16"' \
  "$B16/manifest.json" > "$PREV/manifest.json"
prev_sha=$(sha256sum "$PREV/manifest.json" | cut -d' ' -f1)
ua_prev=$(sha256sum "$PREV/user-data-a.sh" | cut -d' ' -f1)
B17=$W2/bundle17
BENCH_CACHE=$BC BUNDLE=$B17 ORACLE=$ORACLE_FAKE REFS_SRC=$REFS_FAKE \
  timeout 280 "$BUNDLE_SH" --reuse="$PREV" --with-refs --skip-corpus --require=a --user-data=b \
  > "$W2/run-reuse.log" 2>&1
rcu=$?
[ "$rcu" -eq 0 ] && ok "bundle.sh --reuse --with-refs --user-data=b s'exécute" || fail "--reuse : sortie $rcu, $(tail -3 "$W2/run-reuse.log")"
jq -e --slurpfile p "$PREV/manifest.json" '.images == $p[0].images and .payload == $p[0].payload and .toolchain == $p[0].toolchain
     and .surch.id == "sha256:surch-id-16" and .backend.id == "sha256:backend-id-16"' "$B17/manifest.json" >/dev/null 2>&1 \
  && ok "--reuse : images[], payload, outillage et identités recopiés sans recalcul" || fail "--reuse : manifeste différent du repris"
jq -e --arg s "$prev_sha" '.reuse.fromManifestSha256 == $s' "$B17/manifest.json" >/dev/null 2>&1 \
  && ok "--reuse : provenance inscrite (reuse.fromManifestSha256)" || fail "--reuse : provenance absente"
cmp -s "$PREV/inputs/images/alpine_3.tar" "$B17/inputs/images/alpine_3.tar" && cmp -s "$PREV/toolchain.tar.zst" "$B17/toolchain.tar.zst" \
  && ok "--reuse : archive d'image et toolchain.tar.zst identiques octet pour octet" || fail "--reuse : pièces reprises différentes"
[ "$(sha256sum "$B17/user-data-a.sh" 2>/dev/null | cut -d' ' -f1)" = "$ua_prev" ] \
  && ok "--user-data=b : user-data-a.sh repris tel quel (sha256 inchangé)" || fail "user-data-a.sh modifié"
m17=$(sha256sum "$B17/manifest.json" | cut -d' ' -f1)
grep -qx "export MANIFEST_SHA256=$m17" "$B17/user-data-b.sh" && grep -qx "export TOOLCHAIN_SHA256=$tc_sha" "$B17/user-data-b.sh" \
  && ok "user-data-b.sh : nouveau MANIFEST_SHA256, TOOLCHAIN_SHA256 inchangé" || fail "user-data-b.sh : empreintes inattendues"
[ "$(sha256sum "$B17/user-data-b.sh" | cut -d' ' -f1)" = "$(cat "$B17/user-data-b.sh.sha256")" ] \
  && ok "user-data-b.sh.sha256 cohérent" || fail "user-data-b.sh.sha256 incohérent"
exp=$(printf 'inputs/refs/communes.json\ninputs/refs/disposable-mail.txt\ninputs/refs/userDB.json\ninputs/refs/wikidata.json\nmanifest.json')
[ "$(cat "$B17/upload-delta.txt" 2>/dev/null)" = "$exp" ] \
  && ok "upload-delta.txt : les 4 référentiels puis manifest.json, rien d'autre (ni images, ni outillage)" \
  || fail "upload-delta.txt : $(tr '\n' ' ' < "$B17/upload-delta.txt" 2>/dev/null)"
grep -q 'poussée S3 : sautée (--reuse)' "$W2/run-reuse.log" && ok "--reuse : aucune poussée (delta seulement)" || fail "--reuse : poussée tentée"
# Refus : identité différente, ou reprise du bundle publié lui-même.
jq '.surch.image = "ghcr.io/rhanka/surch@sha256:0000"' "$PREV/manifest.json" > "$W2/prev-autre.json"
PREV2=$W2/prev-autre; rm -rf "$PREV2"; cp -a "$PREV" "$PREV2"; mv "$W2/prev-autre.json" "$PREV2/manifest.json"
BENCH_CACHE=$BC BUNDLE=$W2/bundle-refus ORACLE=$ORACLE_FAKE REFS_SRC=$REFS_FAKE \
  timeout 280 "$BUNDLE_SH" --reuse="$PREV2" --with-refs --skip-corpus --require=a --user-data=b > "$W2/run-reuse-refus.log" 2>&1
rcx=$?
[ "$rcx" -ne 0 ] && grep -q 'réutilisation refusée' "$W2/run-reuse-refus.log" && [ ! -e "$W2/bundle-refus/manifest.json" ] \
  && ok "--reuse d'un bundle d'une autre image surch : refusé" || fail "--reuse d'une autre image accepté (sortie $rcx)"
BENCH_CACHE=$BC BUNDLE=$PREV ORACLE=$ORACLE_FAKE REFS_SRC=$REFS_FAKE \
  timeout 280 "$BUNDLE_SH" --reuse="$PREV" --with-refs --skip-corpus --require=a --user-data=b > "$W2/run-reuse-soi.log" 2>&1
rcs=$?
[ "$rcs" -ne 0 ] && grep -q 'bundle publié lui-même' "$W2/run-reuse-soi.log" && [ "$(sha256sum "$PREV/manifest.json" | cut -d' ' -f1)" = "$prev_sha" ] \
  && ok "--reuse du bundle publié lui-même : refusé, rien modifié" || fail "--reuse sur soi accepté (sortie $rcs)"

# ---- run-c : --reuse --new-surch --require=c --user-data=c ------------------
# VM C : ES, backend, auxiliaires et outillage repris octet pour octet ; seule
# l'image surch change. Une cale `docker` simule l'image tirée par digest (id,
# étiquette OCI de révision, `docker save` d'une archive minimale lisible par
# image-digests.mjs) ; aucun appel au vrai docker, aucun réseau.
log "run-c : --reuse --new-surch (image surch nouvelle, rôles c, user-data-c)"
NEW_DIGEST=sha256:c29ffc24658593669cf19f86d01927e0d9f3b7adc3b1ea77533640a26ee2a3c7
NEW_REF=ghcr.io/rhanka/surch@$NEW_DIGEST
NEW_TAG=campaign-v1/surch:sha-16512bb
NEW_COMMIT=16512bbd028b65bafbfa1a283ed833b8bd4ba3ff
mkdir -p "$W2/cale-c"
cat > "$W2/cale-c/docker" <<'CALE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${CALE_JOURNAL:?}"
dernier=${@: -1}
case "$1 $2" in
  "buildx imagetools")
    [ "$dernier" = ghcr.io/rhanka/surch:sha-47f387d2cd4bc8c8e2bbadfdee017770afd315b9 ] || exit 1
    printf '{"digest":"%s"}\n' "${CALE_REF##*@}"
    exit 0 ;;
  "image inspect")
    case "$dernier" in
      "$CALE_REF"|"$CALE_TAG") ;;
      *) exit 1 ;;
    esac
    [ "${CALE_SANS_REF:-0}" = 1 ] && [ "$dernier" = "$CALE_REF" ] && exit 1
    case "$*" in
      *org.opencontainers.image.revision*) printf '%s\n' "$CALE_COMMIT" ;;
      *RepoDigests*) printf '%s\n' "$CALE_REF" ;;
      *) printf 'sha256:surch-id-c\n' ;;
    esac
    exit 0 ;;
  "tag "*) exit 0 ;;
  "version --format") printf '1.48\n'; exit 0 ;;
  "save --platform")
    # Archive OCI minimale (index, manifeste amd64, configuration), empreintes vraies.
    out=$5; d=$(dirname "$out")/.cale-save; rm -rf "$d"; mkdir -p "$d/blobs/sha256"
    cfg='{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["sha256:d1c"]}}'
    ch=$(printf '%s' "$cfg" | sha256sum | cut -d' ' -f1); printf '%s' "$cfg" > "$d/blobs/sha256/$ch"
    man=$(printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","config":{"mediaType":"application/vnd.oci.image.config.v1+json","digest":"sha256:%s","size":%d},"layers":[]}' "$ch" "${#cfg}")
    mh=$(printf '%s' "$man" | sha256sum | cut -d' ' -f1); printf '%s' "$man" > "$d/blobs/sha256/$mh"
    printf '{"schemaVersion":2,"manifests":[{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"sha256:%s","size":%d,"platform":{"architecture":"amd64","os":"linux"}}]}' "$mh" "${#man}" > "$d/index.json"
    printf '[{"Config":"blobs/sha256/%s","RepoTags":["%s"],"Layers":[]}]' "$ch" "$dernier" > "$d/manifest.json"
    tar -C "$d" -cf "$out" index.json manifest.json blobs && rm -rf "$d"
    exit 0 ;;
esac
exit 1
CALE
chmod 755 "$W2/cale-c/docker"
: > "$W2/cale-c.journal"
avec_cale_c() {
  CALE_JOURNAL=$W2/cale-c.journal CALE_REF=$NEW_REF CALE_TAG=$NEW_TAG CALE_COMMIT=$NEW_COMMIT PATH="$W2/cale-c:$PATH" \
  SURCH_IMAGE_REF=$NEW_REF SURCH_DIGEST=$NEW_DIGEST SURCH_TAG=$NEW_TAG SURCH_IMAGE_COMMIT=$NEW_COMMIT \
  BENCH_CACHE=$BC ORACLE=$ORACLE_FAKE REFS_SRC=$REFS_FAKE "$@"
}
BC_C=$W2/bundle-c
avec_cale_c env BUNDLE=$BC_C timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=c --user-data=c --surch-env="$B/surch-env-c.json" > "$W2/run-c.log" 2>&1
rcc=$?
[ "$rcc" -eq 0 ] && ok "bundle.sh --reuse --new-surch --require=c --user-data=c s'exécute" || fail "--new-surch : sortie $rcc, $(tail -3 "$W2/run-c.log")"
jq -e --arg d "$NEW_DIGEST" --arg r "$NEW_REF" --arg t "$NEW_TAG" --arg c "$NEW_COMMIT" '
    .surch.pinnedDigest == $d and .surch.image == $r and .surch.tag == $t and .surch.imageCommit == $c
    and .surch.id == "sha256:surch-id-c" and .surch.revisionLabel == $c
    and .reuse.newSurch.previousTag == "campaign-v1/surch:sha-4a578ce"' "$BC_C/manifest.json" >/dev/null 2>&1 \
  && ok "manifeste C : image surch nouvelle (digest, tag, commit, révision OCI = commit)" || fail "manifeste C : $(jq -c '.surch | {tag,pinnedDigest,imageCommit,id,revisionLabel}' "$BC_C/manifest.json" 2>/dev/null)"
jq -e --arg t "$NEW_TAG" '[.images[] | select(.tag == $t)] | length == 1 and (.[0].roles == ["a","b","c"]) and .[0].archive.config_digest != null
    and .[0].archive.diff_ids == ["sha256:d1c"]' "$BC_C/manifest.json" >/dev/null 2>&1 \
  && ok "images[] : archive surch nouvelle, identité lue dans l'archive, rôles a,b,c" || fail "images[] surch : $(jq -c '.images' "$BC_C/manifest.json" 2>/dev/null | cut -c1-300)"
jq -e '[.images[] | select(.tag == "alpine:3")] | length == 1 and (.[0].roles | index("b") != null and index("c") != null)' "$BC_C/manifest.json" >/dev/null 2>&1 \
  && cmp -s "$PREV/inputs/images/alpine_3.tar" "$BC_C/inputs/images/alpine_3.tar" \
  && ok "alpine:3 embarquée pour b et c (analysis-b : plus de tirage Docker Hub), archive reprise octet pour octet" || fail "alpine:3 : $(jq -c '[.images[] | {tag, roles}]' "$BC_C/manifest.json" 2>/dev/null)"
jq -e '.surch.env.status == "confirmed" and .surch.env.values.SURCH_IDMAP_DISK == "1"
    and .surch.env.values.SURCH_PREFIX_DISK == "1" and .surch.env.values.RUST_LOG == "warn,surch_api=info"
    and (.surch.env.values | has("SURCH_PREFIX_CACHE_MB") | not)
    and (.surch.env.unset_required | index("SURCH_SOURCE_FETCH_PROFILE")) != null' "$BC_C/manifest.json" >/dev/null 2>&1 \
  && ok "env surch du manifeste : SURCH_IDMAP_DISK=1 SURCH_PREFIX_DISK=1 RUST_LOG=warn,surch_api=info (cache par défaut), SOURCE_FETCH_PROFILE exigée absente" || fail "env surch C : $(jq -c '.surch.env' "$BC_C/manifest.json" 2>/dev/null)"
[ -f "$BC_C/inputs/scripts/corpus-guard.mjs" ] && [ -f "$BC_C/inputs/scripts/cas.mjs" ] && [ ! -e "$BC_C/inputs/scripts/corpus-guard.test.mjs" ] \
  && ok "bundle 19 : corpus-guard.mjs et cas.mjs embarqués, sa recette non" || fail "corpus-guard : $(ls "$BC_C/inputs/scripts" | grep -E 'corpus|cas' | tr '\n' ' ')"
mc=$(sha256sum "$BC_C/manifest.json" | cut -d' ' -f1)
grep -qx 'export VM_ROLE=c' "$BC_C/user-data-c.sh" && grep -qx 'export RUN_MAX_S=18900' "$BC_C/user-data-c.sh" \
  && grep -qx "export MANIFEST_SHA256=$mc" "$BC_C/user-data-c.sh" && grep -qx "export TOOLCHAIN_SHA256=$tc_sha" "$BC_C/user-data-c.sh" \
  && [ "$(sha256sum "$BC_C/user-data-c.sh" | cut -d' ' -f1)" = "$(cat "$BC_C/user-data-c.sh.sha256")" ] \
  && ok "user-data-c.sh : VM_ROLE=c, RUN_MAX_S=18900, manifeste C épinglé, outillage repris" || fail "user-data-c.sh : $(grep '^export' "$BC_C/user-data-c.sh" 2>/dev/null | tr '\n' ' ')"
[ -s "$BC_C/inputs/scripts/run-c.sh" ] && [ -s "$BC_C/inputs/scripts/load-merge.mjs" ] && [ -s "$BC_C/inputs/scripts/expected-files-c.txt" ] \
  && [ ! -e "$BC_C/inputs/scripts/run-c.test.sh" ] && [ ! -e "$BC_C/inputs/scripts/load-merge.test.mjs" ] \
  && ok "scripts C embarqués (run-c.sh, load-merge.mjs, expected-files-c.txt), recettes exclues" || fail "scripts C : $(ls "$BC_C/inputs/scripts" | grep -E 'run-c|merge|files-c' | tr '\n' ' ')"
grep -qx 'inputs/images/campaign-v1_surch_sha-16512bb.tar' "$BC_C/upload-delta.txt" && [ "$(tail -1 "$BC_C/upload-delta.txt")" = manifest.json ] \
  && ! grep -q 'alpine_3.tar\|toolchain' "$BC_C/upload-delta.txt" \
  && ok "upload-delta.txt : archive surch nouvelle + manifeste, ni alpine ni outillage" || fail "upload-delta C : $(tr '\n' ' ' < "$BC_C/upload-delta.txt" 2>/dev/null)"
grep -q '^pull' "$W2/cale-c.journal" && fail "--new-surch a tenté un docker pull" || ok "--new-surch : aucun docker pull (le tirage par digest est fait avant, à la main)"
# Refus : sans --reuse ; même image que le bundle repris ; référence épinglée absente.
avec_cale_c env BUNDLE=$W2/bundle-c-x timeout 280 "$BUNDLE_SH" --new-surch --skip-corpus --require=c --user-data=c > "$W2/run-c-x1.log" 2>&1
[ $? -ne 0 ] && grep -q 'new-surch exige --reuse' "$W2/run-c-x1.log" && ok "--new-surch sans --reuse : refusé" || fail "--new-surch sans --reuse accepté"
CALE_JOURNAL=$W2/cale-c.journal CALE_REF=ghcr.io/rhanka/surch@sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad CALE_TAG=campaign-v1/surch:sha-4a578ce \
  CALE_COMMIT=4a578ce48d089e908959acb196cd06e659dc34cd PATH="$W2/cale-c:$PATH" BENCH_CACHE=$BC ORACLE=$ORACLE_FAKE REFS_SRC=$REFS_FAKE BUNDLE=$W2/bundle-c-x2 \
  timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus --require=c --user-data=c > "$W2/run-c-x2.log" 2>&1
[ $? -ne 0 ] && grep -q 'réutilisation refusée' "$W2/run-c-x2.log" && [ ! -e "$W2/bundle-c-x2/manifest.json" ] \
  && ok "--new-surch avec l'image du bundle repris : refusé (--reuse simple)" || fail "--new-surch même image accepté"
avec_cale_c env CALE_SANS_REF=1 BUNDLE=$W2/bundle-c-x3 timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=c --user-data=c > "$W2/run-c-x3.log" 2>&1
[ $? -ne 0 ] && grep -q 'docker pull ghcr.io/rhanka/surch@sha256:c29ffc24' "$W2/run-c-x3.log" && [ ! -e "$W2/bundle-c-x3/manifest.json" ] \
  && ok "image seulement sous étiquette locale : refusée, marche à suivre « docker pull <ref@digest> » (digest jamais cru)" || fail "référence épinglée absente acceptée : $(tail -2 "$W2/run-c-x3.log")"
printf '{"SURCH_IDMAP_DISK":"1","SURCH_SOURCE_FETCH_PROFILE":"1"}\n' > "$W2/env-sfp.json"
avec_cale_c env BUNDLE=$W2/bundle-c-x4 timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=c --user-data=c --surch-env="$W2/env-sfp.json" > "$W2/run-c-x4.log" 2>&1
[ $? -ne 0 ] && grep -q 'SOURCE_FETCH_PROFILE\* : interdit' "$W2/run-c-x4.log" \
  && ok "--surch-env qui pose SURCH_SOURCE_FETCH_PROFILE : refusé" || fail "SURCH_SOURCE_FETCH_PROFILE acceptée"
grep -q -- '--user-data=a|b|c|d' "$BUNDLE_SH" && BENCH_CACHE=$BC "$BUNDLE_SH" --user-data=e > /dev/null 2>&1; [ $? -ne 0 ] \
  && ok "--user-data=e : refusé (rôles a, b, c, d)" || fail "--user-data=e accepté"
# run C : image tirée par digest mais SANS étiquette OCI de révision → refus.
avec_cale_c env CALE_COMMIT='<no value>' BUNDLE=$W2/bundle-c-x5 timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=c --user-data=c > "$W2/run-c-x5.log" 2>&1
[ $? -ne 0 ] && grep -q 'org.opencontainers.image.revision absente' "$W2/run-c-x5.log" && [ ! -e "$W2/bundle-c-x5/manifest.json" ] \
  && ok "--new-surch : image sans étiquette OCI de révision refusée (commit non prouvé)" || fail "image sans révision acceptée : $(tail -2 "$W2/run-c-x5.log")"
# run C : préfixe NEUF (campaign-v1-c), objets repris laissés sous campaign-v1.
avec_cale_c env S3_PREFIX=campaign-v1-c BUNDLE=$W2/bundle-c-base timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=c --user-data=c --surch-env="$B/surch-env-c.json" --base-prefix=campaign-v1 > "$W2/run-c-base.log" 2>&1
rcb=$?
[ "$rcb" -eq 0 ] && grep -qx 'export S3_PREFIX=campaign-v1-c' "$W2/bundle-c-base/user-data-c.sh" \
  && grep -qx 'export S3_BASE_PREFIX=campaign-v1' "$W2/bundle-c-base/user-data-c.sh" \
  && grep -qx 'export TOOLCHAIN_KEY=campaign-v1/toolchain.tar.zst' "$W2/bundle-c-base/user-data-c.sh" \
  && grep -qx 'export CORPUS_KEY=campaign-v1/corpus/deces-28M.ndjson.zst' "$W2/bundle-c-base/user-data-c.sh" \
  && ok "--base-prefix : user-data C = préfixe campaign-v1-c, base campaign-v1, outillage et corpus inchangés laissés sous la base" \
  || fail "--base-prefix : sortie $rcb, $(grep '^export' "$W2/bundle-c-base/user-data-c.sh" 2>/dev/null | tr '\n' ' ') $(tail -2 "$W2/run-c-base.log")"
jq -e '.reuse.s3Layers.prefix == "campaign-v1-c" and .reuse.s3Layers.basePrefix == "campaign-v1"' "$W2/bundle-c-base/manifest.json" > /dev/null 2>&1 \
  && ok "manifeste : couches S3 inscrites (reuse.s3Layers)" || fail "s3Layers : $(jq -c '.reuse' "$W2/bundle-c-base/manifest.json" 2>/dev/null)"
grep -q 'S3_BASE_PREFIX=campaign-v1' "$W2/bundle-c-base/user-data-c.sh" && VM_ROLE=c BENCH_ROOT=$W2/ud-dry bash "$W2/bundle-c-base/user-data-c.sh" --dry-run > "$W2/ud-c-dry.out" 2>&1 \
  && grep -q 'outillage campaign-v1/toolchain.tar.zst, corpus campaign-v1/corpus/deces-28M.ndjson.zst, entrées campaign-v1/inputs puis campaign-v1-c/inputs par-dessus' "$W2/ud-c-dry.out" \
  && ok "user-data C --dry-run : base puis delta, clés de l'outillage et du corpus" || fail "user-data C --dry-run : $(tail -2 "$W2/ud-c-dry.out")"
# run D : rôle d, échantillon de requêtes réelles (données personnelles factices).
printf '%s\n' '{"endpoint":"GET /search","count":2,"statuses":{"200":2},"es":{"query":{"match":{"PRENOM_NOM":"ZZBUNDLENAME"}}}}' > "$W2/realq-fixture.ndjson"
avec_cale_c env S3_PREFIX=campaign-v1-d BUNDLE=$W2/bundle-d timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=d --user-data=d --surch-env="$B/surch-env-c.json" --base-prefix=campaign-v1 --realq="$W2/realq-fixture.ndjson" > "$W2/run-d.log" 2>&1
rcd=$?
[ "$rcd" -eq 0 ] && grep -qx 'export VM_ROLE=d' "$W2/bundle-d/user-data-d.sh" && grep -qx 'export S3_PREFIX=campaign-v1-d' "$W2/bundle-d/user-data-d.sh" \
  && grep -qx 'export RUN_MAX_S=18900' "$W2/bundle-d/user-data-d.sh" \
  && ok "--require=d --user-data=d : user-data D (VM_ROLE=d, préfixe campaign-v1-d, 18900 s)" || fail "bundle D : sortie $rcd, $(tail -3 "$W2/run-d.log")"
jq -e '(.images | length) >= 2 and all(.images[]; .roles | index("d") != null)' "$W2/bundle-d/manifest.json" > /dev/null 2>&1 \
  && ok "images : chaque archive porte le rôle d (B, alpine:3, surch)" || fail "rôles D : $(jq -c '[.images[] | {tag, roles}]' "$W2/bundle-d/manifest.json" 2>/dev/null)"
f=$W2/bundle-d/inputs/private/realq/es-requests.ndjson
[ "$(stat -c %a "$f" 2>/dev/null)" = 600 ] && jq -e '[.files[] | select(.path == "private/realq/es-requests.ndjson")] | length == 1' "$W2/bundle-d/manifest.json" > /dev/null 2>&1 \
  && grep -qx 'inputs/private/realq/es-requests.ndjson' "$W2/bundle-d/upload-delta.txt" \
  && ok "échantillon de requêtes réelles : mode 600, empreinté au manifeste, dans le delta" || fail "échantillon : $(stat -c %a "$f" 2>/dev/null) $(grep private "$W2/bundle-d/upload-delta.txt")"
grep -q 'ZZBUNDLENAME' "$W2/run-d.log" "$W2/bundle-d/manifest.json" "$W2/bundle-d/upload-delta.txt" && fail "valeur de l'échantillon dans le journal ou le manifeste" || ok "aucune valeur de l'échantillon dans le journal ni le manifeste"
for s in run-d.sh realq.mjs s3probe.mjs expected-files-d.txt; do [ -s "$W2/bundle-d/inputs/scripts/$s" ] || fail "bundle D : $s absent"; done
[ ! -e "$W2/bundle-d/inputs/scripts/run-d.test.sh" ] && [ ! -e "$W2/bundle-d/inputs/scripts/run-d.rehearsal.sh" ] && [ ! -e "$W2/bundle-d/inputs/scripts/realq.test.mjs" ] \
  && ok "scripts D embarqués, recettes et répétition exclues" || fail "bundle D : recette embarquée"
avec_cale_c env S3_PREFIX=campaign-v1-d BUNDLE=$W2/bundle-d-x timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=d --user-data=d --realq="$W2/absent.ndjson" > "$W2/run-d-x.log" 2>&1
[ $? -ne 0 ] && grep -q 'échantillon absent' "$W2/run-d-x.log" && ok "--realq vers un fichier absent : refusé" || fail "--realq absent accepté"
# run E : rôle e, 8 h, classe synthétique prefix-oob livrée avec les scripts.
avec_cale_c env S3_PREFIX=campaign-v1-e BUNDLE=$W2/bundle-e timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=e --user-data=e --surch-env="$B/surch-env-c.json" --base-prefix=campaign-v1 --realq="$W2/realq-fixture.ndjson" > "$W2/run-e.log" 2>&1
rce=$?
[ "$rce" -eq 0 ] && grep -qx 'export VM_ROLE=e' "$W2/bundle-e/user-data-e.sh" && grep -qx 'export RUN_MAX_S=28800' "$W2/bundle-e/user-data-e.sh" \
  && grep -qx 'export S3_PREFIX=campaign-v1-e' "$W2/bundle-e/user-data-e.sh" \
  && ok "--require=e --user-data=e : user-data E (VM_ROLE=e, 28800 s, préfixe campaign-v1-e)" || fail "bundle E : sortie $rce, $(tail -3 "$W2/run-e.log")"
jq -e 'all(.images[]; .roles | index("e") != null)' "$W2/bundle-e/manifest.json" > /dev/null 2>&1 \
  && [ -s "$W2/bundle-e/inputs/scripts/run-e.sh" ] && [ -s "$W2/bundle-e/inputs/scripts/realq-prefix-oob.ndjson" ] && [ ! -e "$W2/bundle-e/inputs/scripts/run-e.test.sh" ] \
  && ok "bundle E : images au rôle e, run-e.sh et la classe prefix-oob embarqués, recette exclue" || fail "bundle E : $(jq -c '[.images[] | {tag, roles}]' "$W2/bundle-e/manifest.json" 2>/dev/null | cut -c1-200)"
# VM G : résolution du tag, épingle OCI, corps privés et configuration VM.
printf '%s\n' '{"kind":"median","i":1,"family":"GET /search","share":1,"body":{"query":{"match":{"NOM":"ZZGBUNDLENAME"}}}}' > "$W2/g-fixture.ndjson"
avec_cale_c env -u S3_PREFIX CALE_TAG=campaign-v1/surch:sha-47f387d CALE_COMMIT=47f387d2cd4bc8c8e2bbadfdee017770afd315b9 \
  G_BODIES_FILE="$W2/g-fixture.ndjson" G_ES_ENVELOPES=P1:2.5:8g:4g G_SURCH_ENVELOPES='P3:2:2g P1t:2.5:8g' BUNDLE="$W2/bundle-g" \
  timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus --require=g --user-data=g \
  --base-prefix=campaign-v1 > "$W2/run-g.log" 2>&1
rcg=$?
BG=$W2/bundle-g
privg=$BG/inputs/private/realq/g-bodies.ndjson
[ "$rcg" -eq 0 ] && grep -qx 'export VM_ROLE=g' "$BG/user-data-g.sh" \
  && grep -qx 'export RUN_MAX_S=21600' "$BG/user-data-g.sh" && grep -qx 'export S3_PREFIX=campaign-v1-g' "$BG/user-data-g.sh" \
  && grep -Fxq 'export G_ES_ENVELOPES=P1:2.5:8g:4g' "$BG/user-data-g.sh" \
  && grep -Fxq 'export G_SURCH_ENVELOPES=P3:2:2g\ P1t:2.5:8g' "$BG/user-data-g.sh" \
  && [ -s "$BG/inputs/scripts/g-cpu.mjs" ] \
  && ok "bundle G : rôle, préfixe, budget et enveloppes dans le user-data" || fail "bundle G : sortie $rcg (voir $W2/run-g.log)"
jq -e --arg digest "$NEW_DIGEST" '.surch.pinnedDigest == $digest and .surch.revisionLabel == "47f387d2cd4bc8c8e2bbadfdee017770afd315b9"
    and ([.surch.env.values | .SURCH_POSTINGS_DISK, .SURCH_IDMAP_DISK, .SURCH_PREFIX_DISK, .SURCH_SOURCE_COMPRESS] | all(. == "1"))
    and all(.images[]; .roles | index("g") != null)
    and any(.files[]; .path == "private/realq/g-bodies.ndjson")' "$BG/manifest.json" >/dev/null 2>&1 \
  && grep -q '^buildx imagetools inspect .*ghcr.io/rhanka/surch:sha-47f387d2' "$W2/cale-c.journal" \
  && ok "bundle G : digest résolu et révision OCI contrôlée, env disque et manifeste complets" || fail "bundle G : image, env ou manifeste"
[ "$(stat -c %a "$privg" 2>/dev/null)" = 600 ] && cmp -s "$privg" "$W2/g-fixture.ndjson" \
  && grep -qx 'inputs/private/realq/g-bodies.ndjson' "$BG/upload-delta.txt" \
  && ! grep -qs 'ZZGBUNDLENAME' "$W2/run-g.log" "$BG/manifest.json" "$BG/user-data-g.sh" \
  && ok "bundle G : corps privés mode 600, delta uniquement, aucune valeur dans le journal, le manifeste ou le user-data" || fail "bundle G : confidentialité"

H_COMMIT=f4451bde08bf7a19874e55498ef0dfb75de0bcad
H_REF=ghcr.io/rhanka/surch:sha-$H_COMMIT@sha256:c39f7dce1d053ae865fea05007c78d1d97a6bbbf9caef8c0dfdda5dc99ab446a
BH=$W2/bundle-h
(
  umask 077
  jq -nc 'range(88) as $i | {i:$i,kind:(if $i < 62 then "median" else "slow" end),share:1,body:{query:{match_all:{}}}}' > "$W2/h-g.ndjson"
  jq -nc 'range(200) as $i | {kind:"nested-msm",body:{size:$i,query:{bool:{minimum_should_match:2,should:[{bool:{should:[{match_all:{}}]}},{match_all:{}}]}}}}' > "$W2/h-extra.ndjson"
  jq -nc 'range(4) as $i | {kind:"low-selectivity-fuzzy",es_total:100000,body:{size:$i,query:{match:{name:{query:"fixture",fuzziness:"AUTO"}}}}}' >> "$W2/h-extra.ndjson"
  printf 'fixture\n' > "$W2/h-corpus"
)
H_PREV=$W2/prev-h
cp -a "$PREV" "$H_PREV"
H_PAYLOAD=$W2/h-payload
mkdir -p "$H_PAYLOAD/"{bin,node/bin,node/lib/node_modules/npm/node-gyp,tsx/node_modules/tsx/dist}
for executable in bin/tsx bin/s5cmd node/bin/node; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$H_PAYLOAD/$executable"
  chmod 755 "$H_PAYLOAD/$executable"
done
touch "$H_PAYLOAD/node/LICENSE" "$H_PAYLOAD/node/lib/node_modules/npm/node-gyp/helper.py" \
  "$H_PAYLOAD/tsx/node_modules/tsx/dist/cli.mjs"
tar --zstd -cf "$H_PREV/toolchain.tar.zst" -C "$H_PAYLOAD" .
jq --arg sha "$(sha256sum "$H_PREV/toolchain.tar.zst" | cut -d' ' -f1)" \
  --argjson bytes "$(stat -c %s "$H_PREV/toolchain.tar.zst")" '.payload += {sha256:$sha, bytes:$bytes}' \
  "$PREV/manifest.json" > "$H_PREV/manifest.json"
h_bundle() {
  local mode=$1
  shift
  local -a options=()
  if [ "$mode" = draft ]; then options+=(--h-draft); fi
  avec_cale_c env -u S3_PREFIX CALE_REF="$H_REF" CALE_TAG="campaign-v1/surch:sha-${H_COMMIT:0:7}" \
    CALE_COMMIT="$H_COMMIT" G_BODIES_FILE="$W2/h-g.ndjson" CORPUS="$W2/h-corpus" \
    "$@" "$BUNDLE_SH" --reuse="$H_PREV" --new-surch --base-prefix=campaign-v1 \
    --require=h --user-data=h --no-upload "${options[@]}"
}
h_bundle full BUNDLE="$BH" H_EXTRA_BODIES_FILE="$W2/h-extra.ndjson" > "$W2/run-h.log" 2>&1
[ $? -ne 0 ] && grep -q 'archive config differs from the pinned image' "$W2/run-h.log" \
  && [ ! -e "$BH/manifest.json" ] \
  && ok "Run H rejects an image export with an unpinned config" || fail "Run H accepted another config"

BDH=$W2/bundle-h-draft
h_bundle draft BUNDLE="$BDH" CALE_SANS_REF=1 H_EXTRA_BODIES_FILE= > "$W2/run-h-draft.log" 2>&1
[ $? -eq 0 ] && jq -e '
  .runH.draft == true and .runH.missing == ["private_parity_and_fuzzy_sample","pinned_surch_image"]
  and any(.images[]; .missing == true and .roles == ["h"])' "$BDH/manifest.json" >/dev/null \
  && [ ! -e "$BDH/upload-delta.txt" ] && ! bash "$BDH/user-data-h.sh" > "$W2/run-h-draft-guard.log" 2>&1 \
  && grep -q 'local dry-run only' "$W2/run-h-draft-guard.log" \
  && ok "Run H draft carries omissions and rejects boot" || fail "Run H draft"
tar --zstd -tf "$BDH/toolchain.tar.zst" > "$W2/h-members.log"
! grep -E '\.py$|node-gyp' "$W2/h-members.log" && grep -qx './node/bin/node' "$W2/h-members.log" \
  && grep -qx 'export TOOLCHAIN_KEY=campaign-v1-h/toolchain.tar.zst' "$BDH/user-data-h.sh" \
  && ok "Run H rebuilds and pins the runtime-only payload in the overlay" || fail "Run H runtime payload"

avec_cale_c env BUNDLE=$W2/bundle-c-x6 timeout 280 "$BUNDLE_SH" --new-surch --skip-corpus --require=c --user-data=c --base-prefix=campaign-v1 > "$W2/run-c-x6.log" 2>&1
[ $? -ne 0 ] && ok "--base-prefix sans --reuse : refusé" || fail "--base-prefix sans --reuse accepté"
avec_cale_c env S3_PREFIX=campaign-v1 BUNDLE=$W2/bundle-c-x7 timeout 280 "$BUNDLE_SH" --reuse="$PREV" --new-surch --with-refs --skip-corpus \
  --require=c --user-data=c --base-prefix=campaign-v1 > "$W2/run-c-x7.log" 2>&1
[ $? -ne 0 ] && grep -q 'un seul préfixe' "$W2/run-c-x7.log" && ok "--base-prefix = S3_PREFIX : refusé" || fail "--base-prefix = S3_PREFIX accepté"

# ---- Run J variants (RUN_J_VARIANT=j|k|l|m, default j) ----------------------
log "Run J variants: switch, K, L and M pins and collectors, J unchanged"
grep -q 'RUN_J_VARIANT=${RUN_J_VARIANT:-j}' "$BUNDLE_SH" \
  && ok "RUN_J_VARIANT defaults to j" || fail "RUN_J_VARIANT default missing"
grep -q 'RUN_J_VARIANT must be j, k, l or m' "$BUNDLE_SH" \
  && ok "invalid RUN_J_VARIANT rejected" || fail "RUN_J_VARIANT guard missing"
grep -q 'SURCH_IMAGE_COMMIT=77f802709d89fd545f2337d7ede675fd15b5c50c' "$BUNDLE_SH" \
  && ok "Run K surch commit 77f8027 pinned" || fail "Run K commit missing"
grep -q 'SURCH_DIGEST=sha256:5466dfc4937ca1c113dd6fecc8e27de2075f07456a441805808cd6e73746c5bf' "$BUNDLE_SH" \
  && ok "Run K surch digest 5466dfc4 pinned" || fail "Run K digest missing"
grep -q 'H_SURCH_CONFIG=sha256:7d4c08a0f13aa5febf00e29d73f75c15e65e217d0c2d7f875ed34f2dba5b6d35' "$BUNDLE_SH" \
  && ok "Run K image config 7d4c08a0 pinned" || fail "Run K config missing"
grep -q 'S3_PREFIX=campaign-v1-k' "$BUNDLE_SH" \
  && ok "Run K S3 prefix campaign-v1-k" || fail "Run K prefix missing"
grep -q 'collector-k.json' "$BUNDLE_SH" \
  && grep -q 'host:"bench-engine-2026-12-k"' "$BUNDLE_SH" \
  && grep -q 'output:"tmp/bench-cache/campaign-v1/results-k"' "$BUNDLE_SH" \
  && ok "Run K collector (host bench-engine-2026-12-k, output results-k)" \
  || fail "Run K collector missing"
grep -q 'SURCH_IMAGE_COMMIT=6f21b856f8303b0fe43ea3657022e32629977cb7' "$BUNDLE_SH" \
  && ok "Run L surch commit 6f21b85 pinned" || fail "Run L commit missing"
grep -q 'SURCH_DIGEST=sha256:b5aacb78363de4e66c949b3e6f1591d7b91b16e9751134f16f3f5715b5bb14d9' "$BUNDLE_SH" \
  && ok "Run L surch digest b5aacb78 pinned" || fail "Run L digest missing"
grep -q 'H_SURCH_CONFIG=sha256:5c3b6dd37e3cba187fd2c6a72d45213244dea1e9176655d0fc3228ece1bd11de' "$BUNDLE_SH" \
  && ok "Run L image config 5c3b6dd3 pinned" || fail "Run L config missing"
grep -q 'S3_PREFIX=campaign-v1-l' "$BUNDLE_SH" \
  && ok "Run L S3 prefix campaign-v1-l" || fail "Run L prefix missing"
grep -q 'collector-l.json' "$BUNDLE_SH" \
  && grep -q 'host:"bench-engine-2026-12-l"' "$BUNDLE_SH" \
  && grep -q 'output:"tmp/bench-cache/campaign-v1/results-l"' "$BUNDLE_SH" \
  && ok "Run L collector (host bench-engine-2026-12-l, output results-l)" \
  || fail "Run L collector missing"
grep -q 'SURCH_IMAGE_COMMIT=30c85e8fe99483f1e5d67a8ea28703b84826fecf' "$BUNDLE_SH" \
  && ok "Run M candidate commit 30c85e8 pinned" || fail "Run M commit missing"
grep -q 'SURCH_DIGEST=sha256:17a166264571d839468fa0dd78e08ee2895d79ca57049185bc3f448c411dd63f' "$BUNDLE_SH" \
  && ok "Run M candidate digest 17a16626 pinned" || fail "Run M digest missing"
grep -q 'SURCH_BASELINE_COMMIT=6f21b856f8303b0fe43ea3657022e32629977cb7' "$BUNDLE_SH" \
  && grep -q 'SURCH_BASELINE_DIGEST=sha256:b5aacb78363de4e66c949b3e6f1591d7b91b16e9751134f16f3f5715b5bb14d9' "$BUNDLE_SH" \
  && grep -q 'SURCH_BASELINE_CONFIG=sha256:5c3b6dd37e3cba187fd2c6a72d45213244dea1e9176655d0fc3228ece1bd11de' "$BUNDLE_SH" \
  && ok "Run M baseline pins match Run L (6f21b85)" || fail "Run M baseline pins missing"
grep -q 'S3_PREFIX=campaign-v1-m' "$BUNDLE_SH" \
  && ok "Run M S3 prefix campaign-v1-m" || fail "Run M prefix missing"
grep -q 'collector-m.json' "$BUNDLE_SH" \
  && grep -q 'host:"bench-engine-2026-12-m"' "$BUNDLE_SH" \
  && grep -q 'output:"tmp/bench-cache/campaign-v1/results-m"' "$BUNDLE_SH" \
  && ok "Run M collector (host bench-engine-2026-12-m, output results-m)" \
  || fail "Run M collector missing"
grep -q 'replay-seal.mjs replay-run.mjs replay-report.mjs expected-files-m.txt' "$BUNDLE_SH" \
  && ok "Run M scripts and expected-files-m.txt required in bundle" \
  || fail "Run M scripts missing in bundle"
! grep -qE 'export REPLAY_KEY_HEX=' "$BUNDLE_SH" \
  && ok "bundle.sh never exports REPLAY_KEY_HEX into user-data" \
  || fail "bundle.sh must never export REPLAY_KEY_HEX"
# L5: M_SURCH_CONFIG guard must fire immediately in the *,j,* case block before image collection.
if RUN_J_VARIANT=m M_SURCH_CONFIG="" BUNDLE="$W2/bundle-m-noconf" timeout 60 "$BUNDLE_SH" \
   --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/run-m-noconf.log" 2>&1; then
  fail "L5: bundle.sh Run M must fail immediately when M_SURCH_CONFIG is empty"
else
  grep -q 'Run M requires M_SURCH_CONFIG as sha256:' "$W2/run-m-noconf.log" \
    && ok "L5: bundle.sh Run M rejects empty M_SURCH_CONFIG before image collection" \
    || fail "L5: unexpected failure for empty M_SURCH_CONFIG ($(cat "$W2/run-m-noconf.log"))"
fi
if RUN_J_VARIANT=m M_SURCH_CONFIG="not-a-digest" BUNDLE="$W2/bundle-m-badconf" timeout 60 "$BUNDLE_SH" \
   --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/run-m-badconf.log" 2>&1; then
  fail "L5: bundle.sh Run M must fail immediately when M_SURCH_CONFIG is invalid"
else
  grep -q 'Run M requires M_SURCH_CONFIG as sha256:' "$W2/run-m-badconf.log" \
    && ok "L5: bundle.sh Run M rejects invalid M_SURCH_CONFIG before image collection" \
    || fail "L5: unexpected failure for invalid M_SURCH_CONFIG ($(cat "$W2/run-m-badconf.log"))"
fi
grep -q 'SURCH_IMAGE_COMMIT=89f893ac80480e250ccfff5be4c553e35f5efb30' "$BUNDLE_SH" \
  && grep -q 'S3_PREFIX=campaign-v1-j' "$BUNDLE_SH" \
  && grep -q 'H_SURCH_CONFIG=sha256:8f35eed2da7402874619cae941757c6598d0fa5a8e5dd0d010f5fbdcc85b250f' "$BUNDLE_SH" \
  && grep -q 'host:"bench-engine-2026-12-j"' "$BUNDLE_SH" \
  && ok "Run J unchanged (89f893a pins, campaign-v1-j, collector-j host)" \
  || fail "Run J defaults changed"

# ---- FIX5 F5: assert_overlay_inputs carry-forward check -------------------
log "F5: assert_overlay_inputs (bundle-l -> bundle-m carry-forward)"
sed -n '/^assert_overlay_inputs() {/,/^}/p' "$BUNDLE_SH" > "$W/assert_overlay_inputs.sh"
if [ -s "$W/assert_overlay_inputs.sh" ]; then
  F5D=$W/f5
  mkdir -p "$F5D/inputs"
  printf 'unchanged-base' > "$F5D/inputs/base.txt"
  printf 'carried-from-l' > "$F5D/inputs/carried.txt"
  printf 'changed-in-m' > "$F5D/inputs/changed.txt"
  sha_base=$(sha256sum "$F5D/inputs/base.txt" | awk '{print $1}')
  sha_car=$(sha256sum "$F5D/inputs/carried.txt" | awk '{print $1}')
  sha_chg=$(sha256sum "$F5D/inputs/changed.txt" | awk '{print $1}')
  sha_old=$(printf 'old' | sha256sum | awk '{print $1}')
  jq -n --arg sb "$sha_base" --arg sc "$sha_car" --arg so "$sha_old" '{
    reuse:{s3Layers:{basePrefix:"campaign-v1"}},
    files:[
      {path:"base.txt",bytes:14,sha256:$sb},
      {path:"carried.txt",bytes:14,sha256:$sc},
      {path:"changed.txt",bytes:3,sha256:$so}
    ],
    runJ:{draft:false,overlay_inputs:["carried.txt"]}
  }' > "$F5D/prev.json"
  jq -n --arg sb "$sha_base" --arg sc "$sha_car" --arg sg "$sha_chg" '{
    reuse:{s3Layers:{basePrefix:"campaign-v1"}},
    files:[
      {path:"base.txt",bytes:14,sha256:$sb},
      {path:"carried.txt",bytes:14,sha256:$sc},
      {path:"changed.txt",bytes:12,sha256:$sg}
    ],
    runJ:{draft:false,overlay_inputs:["carried.txt","changed.txt"]}
  }' > "$F5D/cur-ok.json"
  jq '.runJ.overlay_inputs = ["changed.txt"]' "$F5D/cur-ok.json" > "$F5D/cur-drop-carried.json"
  jq '.runJ.overlay_inputs = ["carried.txt"]' "$F5D/cur-ok.json" > "$F5D/cur-drop-changed.json"
  jq '.runJ.overlay_inputs = ["base.txt","carried.txt","changed.txt"]' "$F5D/cur-ok.json" > "$F5D/cur-extra.json"
  jq '.runJ.overlay_inputs = ["carried.txt","carried.txt","changed.txt"]' "$F5D/cur-ok.json" > "$F5D/cur-dup.json"
  jq '.files[1].sha256 = "0000000000000000000000000000000000000000000000000000000000000000"' "$F5D/cur-ok.json" > "$F5D/cur-badsha.json"
  f5_call() {
    bash -c 'set -euo pipefail; die() { echo "DIE: $*" >&2; exit 1; }; . "$1"; assert_overlay_inputs "$2" "$3" "$4" "$5"' \
      _ "$W/assert_overlay_inputs.sh" "$1" "$F5D/prev.json" campaign-v1 "$F5D/inputs"
  }
  if f5_call "$F5D/cur-ok.json" >/dev/null 2>&1 \
     && ! f5_call "$F5D/cur-drop-carried.json" >/dev/null 2>&1 \
     && ! f5_call "$F5D/cur-drop-changed.json" >/dev/null 2>&1 \
     && ! f5_call "$F5D/cur-extra.json" >/dev/null 2>&1 \
     && ! f5_call "$F5D/cur-dup.json" >/dev/null 2>&1 \
     && ! f5_call "$F5D/cur-badsha.json" >/dev/null 2>&1; then
    ok "F5: assert_overlay_inputs accepts exact changed ∪ carried and rejects drops/extras/dups/sha-mismatch"
  else
    fail "F5: assert_overlay_inputs failed validation cases"
  fi
  # End-to-end carry-forward via bundle.sh --reuse (synthetic prev bundle-l -> bundle-m).
  F5_PREV=$W2/prev-l-carry
  rm -rf "$F5_PREV"
  cp -a "$PREV" "$F5_PREV"
  printf 'carried-l-content\n' > "$F5_PREV/inputs/scripts/carried-l.txt"
  cl_sha=$(sha256sum "$F5_PREV/inputs/scripts/carried-l.txt" | awk '{print $1}')
  jq --arg sha "$cl_sha" '
    .reuse = {fromManifestSha256:"0000", s3Layers:{prefix:"campaign-v1-l", basePrefix:"campaign-v1", rule:"test"}}
    | .files += [{path:"scripts/carried-l.txt", bytes:18, sha256:$sha}]
    | .files |= sort_by(.path)
    | .runJ = {draft:false, missing:[], overlay_inputs:["scripts/carried-l.txt"]}
  ' "$F5_PREV/manifest.json" > "$F5_PREV/manifest.json.tmp"
  mv "$F5_PREV/manifest.json.tmp" "$F5_PREV/manifest.json"
  # Verify jq carry-forward expression matches bundle.sh write_manifest logic when carried file is in new files[].
  jq -e --slurpfile prev "$F5_PREV/manifest.json" --arg basePrefix campaign-v1 '
    ($prev[0].files | map({key:.path,value:.sha256}) | from_entries) as $base
    | (.files | map(.path) | map({key:.,value:true}) | from_entries) as $present
    | (if ($basePrefix != "" and $prev[0].reuse.s3Layers.basePrefix == $basePrefix)
       then (($prev[0].runJ.overlay_inputs // []) | map(select($present[.])))
       else [] end) as $carried
    | ([.files[] | select($base[.path] != .sha256) | .path] + $carried | unique | sort) as $delta
    | ($delta | index("scripts/carried-l.txt")) != null
  ' "$F5_PREV/manifest.json" >/dev/null 2>&1 \
    && ok "F5: bundle-l -> bundle-m carry-forward keeps unchanged overlay_inputs entry" \
    || fail "F5: bundle-l -> bundle-m carry-forward dropped unchanged entry"
else
  fail "F5: assert_overlay_inputs not found in bundle.sh"
fi

# ---- FIX5 F6: user-data included in secret scan + Run M 64-hex guard ------
log "F6: user-data secret scan and Run M 64-hex guard"
grep -q 'SCAN_TARGETS+=("\$ud")' "$BUNDLE_SH" \
  && grep -q 'check_user_data_no_key' "$BUNDLE_SH" \
  && ok "F6: scan_secrets includes user-data-*.sh and calls check_user_data_no_key" \
  || fail "F6: scan_secrets missing user-data coverage"
sed -n '/^check_user_data_no_key() {/,/^}/p' "$BUNDLE_SH" > "$W/check_ud.sh"
if [ -s "$W/check_ud.sh" ]; then
  F6D=$W/f6
  mkdir -p "$F6D"
  cat > "$F6D/ud-ok.sh" <<'UD'
#!/usr/bin/env bash
export MANIFEST_SHA256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export TOOLCHAIN_SHA256=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
# --- run-m-start ---
# Key is NEVER embedded here; push replay.key to the 0700 tmpfs drop dir logged by REPLAY_KEY_WAITING.
export RUN_J_VARIANT=m
export REPLAY_PACK_KEY=replay/pack.sealed
export REPLAY_PACK_SHA256=1111111111111111111111111111111111111111111111111111111111111111
export REPLAY_WORKLOADS=R1a,R1b,R2x1,R2x4,R3
export SURCH_BASELINE_IMAGE=campaign-v1/surch:sha-6f21b85
export SURCH_BASELINE_COMMIT=6f21b856f8303b0fe43ea3657022e32629977cb7
export SURCH_BASELINE_DIGEST=sha256:2222222222222222222222222222222222222222222222222222222222222222
export SURCH_BASELINE_CONFIG=sha256:3333333333333333333333333333333333333333333333333333333333333333
# --- run-m-end ---
UD
  cp "$F6D/ud-ok.sh" "$F6D/ud-keyhex.sh"
  sed -i '/# --- run-m-end ---/i export REPLAY_KEY_HEX=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' "$F6D/ud-keyhex.sh"
  cp "$F6D/ud-ok.sh" "$F6D/ud-barehex.sh"
  sed -i '/# --- run-m-end ---/i export SOME_OTHER_VAR=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789' "$F6D/ud-barehex.sh"
  cp "$F6D/ud-ok.sh" "$F6D/ud-outside.sh"
  printf 'export OTHER=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789\n' >> "$F6D/ud-outside.sh"
  cp "$F6D/ud-ok.sh" "$F6D/ud-outside-keyhex.sh"
  printf 'export REPLAY_KEY_HEX=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n' >> "$F6D/ud-outside-keyhex.sh"
  cat > "$F6D/ud-nom-outside.sh" <<'UD'
#!/usr/bin/env bash
export MANIFEST_SHA256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export OTHER_VAR=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
UD
  cp "$F6D/ud-ok.sh" "$F6D/ud-pin-in-block.sh"
  sed -i '/# --- run-m-end ---/i export MANIFEST_SHA256=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' "$F6D/ud-pin-in-block.sh"
  cp "$F6D/ud-ok.sh" "$F6D/ud-pin-trailing.sh"
  printf 'export MANIFEST_SHA256=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd # extra\n' >> "$F6D/ud-pin-trailing.sh"
  f6_call() {
    bash -c 'set -euo pipefail; log() { :; }; . "$1"; check_user_data_no_key "$2"' _ "$W/check_ud.sh" "$1"
  }
  if f6_call "$F6D/ud-ok.sh" >/dev/null 2>&1 \
     && ! f6_call "$F6D/ud-keyhex.sh" >/dev/null 2>&1 \
     && ! f6_call "$F6D/ud-barehex.sh" >/dev/null 2>&1 \
     && ! f6_call "$F6D/ud-outside.sh" >/dev/null 2>&1 \
     && ! f6_call "$F6D/ud-outside-keyhex.sh" >/dev/null 2>&1 \
     && ! f6_call "$F6D/ud-nom-outside.sh" >/dev/null 2>&1 \
     && ! f6_call "$F6D/ud-pin-in-block.sh" >/dev/null 2>&1 \
     && ! f6_call "$F6D/ud-pin-trailing.sh" >/dev/null 2>&1; then
    ok "F6/N2: check_user_data_no_key scans whole file with pin allowlist and rejects unexpected 64-hex inside or outside Run M block"
  else
    fail "F6/N2: check_user_data_no_key validation failed"
  fi
else
  fail "F6: check_user_data_no_key not found in bundle.sh"
fi

# ---- Run M Fleet (lot 4): 8 per-slot user-datas, 64-hex scan, collector-m-fleet.json ----
log "Run M Fleet (lot 4): 8 user-data-m-*.sh files, PRO2-L builders, BASIC3-X4C-16G serving, RUN_MAX=2400, 64-hex scan"
MF="$W/m-fleet"
mkdir -p "$MF/bundle" "$MF/cache/campaign-v1"
if (
  set -euo pipefail
  B=$B
  BUNDLE=$MF/bundle
  BENCH_CACHE=$MF/cache
  S3_PREFIX=campaign-v1-m
  S3_BASE_PREFIX=
  S3_ENDPOINT=https://s3.fr-par.scw.cloud
  S3_REGION=fr-par
  RUN_MAX_M=2400
  RUN_MAX_BUILD_M=4800
  SURCH_IMAGE_COMMIT=30c85e8fe99483f1e5d67a8ea28703b84826fecf
  PAYLOAD_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  REPLAY_PACK_KEY=replay/pack.sealed
  REPLAY_PACK_SHA256=1111111111111111111111111111111111111111111111111111111111111111
  REPLAY_KEY_WAIT_S=5400
  SURCH_BASELINE_TAG=campaign-v1/surch:sha-6f21b85
  SURCH_BASELINE_COMMIT=6f21b856f8303b0fe43ea3657022e32629977cb7
  SURCH_BASELINE_DIGEST=sha256:b5aacb78363de4e66c949b3e6f1591d7b91b16e9751134f16f3f5715b5bb14d9
  SURCH_BASELINE_CONFIG=sha256:5c3b6dd37e3cba187fd2c6a72d45213244dea1e9176655d0fc3228ece1bd11de
  log() { :; }; die() { echo "die: $*" >&2; exit 1; }
  sha() { sha256sum "$1" | cut -d' ' -f1; }
  eval "$(awk '/^check_user_data_no_key\(\) \{/,/^\}/; /^m_fleet_workload_seconds\(\) \{/,/^\}/; /^m_fleet_slot_budget\(\) \{/,/^\}/; /^m_fleet_budget_check\(\) \{/,/^\}/; /^m_fleet_slot_specs\(\) \{/,/^\}/; /^write_m_fleet_user_data\(\) \{/,/^\}/; /^write_m_fleet_collector\(\) \{/,/^\}/' "$BUNDLE_SH")"
  write_m_fleet_user_data aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  write_m_fleet_collector
  for s in m-build-es m-build-cand m-build-base m-es m-cand-a m-cand-b m-base m-g1; do
    ud="$BUNDLE/user-data-$s.sh"
    [ -s "$ud" ] && [ -s "$ud.sha256" ]
    check_user_data_no_key "$ud"
    ! grep -qE 'REPLAY_KEY_HEX=[0-9a-fA-F]{64}' "$ud"
    grep -q '^export SURCH_IMAGE_COMMIT=30c85e8fe99483f1e5d67a8ea28703b84826fecf$' "$ud"
  done
  for s in m-build-es m-build-cand m-build-base; do
    grep -q '^export VM_NEEDS_CORPUS_ZST=1$' "$BUNDLE/user-data-$s.sh"
    grep -q '^export RUN_MAX_S=4800$' "$BUNDLE/user-data-$s.sh"
    grep -q '^export C_BOOT_MARGIN_S=600$' "$BUNDLE/user-data-$s.sh"
    grep -q '^export J_PACK_RESERVE_S=600$' "$BUNDLE/user-data-$s.sh"
  done
  for s in m-es m-cand-a m-cand-b m-base m-g1; do
    grep -q '^export VM_NEEDS_CORPUS_ZST=0$' "$BUNDLE/user-data-$s.sh"
    grep -q '^export RUN_MAX_S=2400$' "$BUNDLE/user-data-$s.sh"
    grep -q '^export C_BOOT_MARGIN_S=300$' "$BUNDLE/user-data-$s.sh"
    grep -q '^export J_PACK_RESERVE_S=300$' "$BUNDLE/user-data-$s.sh"
  done
  grep -q '^export M_WARMUP_S=60$' "$BUNDLE/user-data-m-es.sh"
  grep -q '^export M_S1_S=300$' "$BUNDLE/user-data-m-es.sh"
  grep -q '^export M_S2_S=600$' "$BUNDLE/user-data-m-es.sh"
  grep -q '^export M_R1B_S=630$' "$BUNDLE/user-data-m-g1.sh"
  grep -q '^export M_ABBA_S=300$' "$BUNDLE/user-data-m-g1.sh"
  grep -q '^export VM_ENGINE_FILTER=es$' "$BUNDLE/user-data-m-es.sh"
  grep -q '^export VM_ENGINE_FILTER=surch-candidate$' "$BUNDLE/user-data-m-cand-a.sh"
  grep -q '^export VM_ENGINE_FILTER=surch-baseline$' "$BUNDLE/user-data-m-base.sh"
  grep -q '^export VM_ENGINE_FILTER=all$' "$BUNDLE/user-data-m-g1.sh"
  jq -e '
    .schema == "campaign-v1/collector-m-fleet" and
    .interval_s == 15 and
    .run_max_s == 2400 and
    .budget.serve_boot_margin_s == 300 and
    .budget.serve_pack_reserve_s == 300 and
    .budget.serve_margin_s == 300 and
    .stages["0"].flavor == "PRO2-L" and
    (.stages["0"].slots == ["m-build-es","m-build-cand","m-build-base"]) and
    .stages["1"].flavor == "BASIC3-X4C-16G" and
    (.stages["1"].slots == ["m-es","m-cand-a","m-cand-b","m-base","m-g1"]) and
    .serving_caps.cpus == 3.5 and .serving_caps.memory == "10g" and .serving_caps.es_heap == "3g" and
    (.slots | length == 8 and all((.user_data_sha256 | length) == 64 and .budget.usable_replay_s >= .budget.required_replay_s and .budget.surplus_s >= 0))
  ' "$BUNDLE/collector-m-fleet.json" >/dev/null
  # F4 fail-fast checks: insufficient RUN_MAX, oversized workload plan, old 1200/900 margins, low build RUN_MAX
  ! (RUN_MAX_M=1800 m_fleet_budget_check) 2>/dev/null
  ! (RUN_MAX_M=2400 M_S2_S=900 m_fleet_budget_check) 2>/dev/null
  ! (RUN_MAX_M=2400 M_SERVE_BOOT_MARGIN_S=1200 M_SERVE_PACK_RESERVE_S=900 m_fleet_budget_check) 2>/dev/null
  ! (RUN_MAX_BUILD_M=2000 m_fleet_budget_check) 2>/dev/null
  # Dataprep timeout must fit inside usable build time (2520 + 300 + 300 + 1200 = 4320 > 3600)
  ! (RUN_MAX_BUILD_M=3600 M_BUILD_METHOD=dataprep M_DATAPREP_TIMEOUT_S=2520 m_fleet_budget_check) 2>/dev/null
  ! (RUN_MAX_BUILD_M=4800 M_BUILD_METHOD=dataprep M_DATAPREP_TIMEOUT_S=3600 m_fleet_budget_check) 2>/dev/null
  (RUN_MAX_BUILD_M=3600 M_BUILD_METHOD=bulk m_fleet_budget_check)
  # Snapshot subdir SSOT: missing SURCH_IMAGE_COMMIT must fail instead of falling back to old literal
  ! (SURCH_IMAGE_COMMIT="" m_fleet_slot_specs) 2>/dev/null
  # Raising RUN_MAX_M resolves an oversized S2 plan
  (RUN_MAX_M=3000 M_S2_S=900 m_fleet_budget_check)
  # Default zone is fr-par-1; BENCH_ZONE=fr-par-2 overrides top-level and per-slot zone and flips fallback_zones
  jq -e '.zone == "fr-par-1" and .fallback_zones == ["fr-par-2", "fr-par-3"] and all(.slots[]; .zone == "fr-par-1")' "$BUNDLE/collector-m-fleet.json" >/dev/null
  BENCH_ZONE=fr-par-2 write_m_fleet_collector
  jq -e '.zone == "fr-par-2" and .fallback_zones == ["fr-par-1", "fr-par-3"] and all(.slots[]; .zone == "fr-par-2")' "$BUNDLE/collector-m-fleet.json" >/dev/null
) > "$W/m-fleet.log" 2>&1; then
  ok "Run M Fleet (lot 4 + F4): all 8 user-data-m-*.sh generated, scanned, explicit budgets exported, collector-m-fleet.json and fail-fast budget checks verified"
else
  fail "Run M Fleet (lot 4) failed ($(cat "$W/m-fleet.log"))"
fi

# ---- Run M top-level flow regression (no call-before-def, BENCH_ZONE) ------
log "Run M top-level flow: real bundle.sh invocation with RUN_J_VARIANT=m and BENCH_ZONE=fr-par-2"
M_CFG=sha256:4ef0d0984a26a19f4782b40c85c583bd79d494c9c8289aef9e8cccf1645cd52d
M_BASE_CFG=sha256:5c3b6dd37e3cba187fd2c6a72d45213244dea1e9176655d0fc3228ece1bd11de
M_CAND_DIGEST=sha256:17a166264571d839468fa0dd78e08ee2895d79ca57049185bc3f448c411dd63f
M_CAND_COMMIT=30c85e8fe99483f1e5d67a8ea28703b84826fecf
M_CAND_TAG=campaign-v1/surch:sha-30c85e8
M_BASE_DIGEST=sha256:b5aacb78363de4e66c949b3e6f1591d7b91b16e9751134f16f3f5715b5bb14d9
M_BASE_COMMIT=6f21b856f8303b0fe43ea3657022e32629977cb7
M_BASE_TAG=campaign-v1/surch:sha-6f21b85

# 1. Invalid BENCH_ZONE rejected before any work.
if BENCH_ZONE=invalid-zone BUNDLE="$W2/bundle-m-badzone" timeout 60 "$BUNDLE_SH" \
   --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/run-m-badzone.log" 2>&1; then
  fail "bundle.sh accepted invalid BENCH_ZONE"
else
  grep -q 'invalid BENCH_ZONE: invalid-zone' "$W2/run-m-badzone.log" \
    && ok "bundle.sh rejects invalid BENCH_ZONE" \
    || fail "unexpected failure for invalid BENCH_ZONE ($(cat "$W2/run-m-badzone.log"))"
fi

# 2. Top-level RUN_J_VARIANT=m invokes m_fleet_budget_check directly (must fail on budget, never rc 127).
RUN_J_VARIANT=m M_SURCH_CONFIG="$M_CFG" RUN_MAX_M=1800 BUNDLE="$W2/bundle-m-lowmax" \
  timeout 60 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload \
  > "$W2/run-m-lowmax.log" 2>&1
rc_ml=$?
if [ "$rc_ml" -eq 1 ] && grep -q 'Run M fleet budget insufficient' "$W2/run-m-lowmax.log" \
   && ! grep -qE 'commande introuvable|command not found' "$W2/run-m-lowmax.log"; then
  ok "top-level RUN_J_VARIANT=m invokes m_fleet_budget_check (fails on low budget, not rc 127)"
else
  fail "top-level RUN_J_VARIANT=m budget check failed unexpectedly (rc=$rc_ml: $(cat "$W2/run-m-lowmax.log"))"
fi

# 3. Real top-level Run M bundle build with stub docker and BENCH_ZONE=fr-par-2.
mkdir -p "$W2/cale-m"
# Compute real SHA256 of two minimal OCI configs so real image-digests.mjs validates them cleanly.
M_CAND_CFG_JSON='{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["sha256:d1m"]}}'
M_BASE_CFG_JSON='{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["sha256:d1l"]}}'
M_REAL_CAND_CFG=sha256:$(printf '%s' "$M_CAND_CFG_JSON" | sha256sum | cut -d' ' -f1)
cat > "$W2/cale-m/docker" <<'CALE'
#!/usr/bin/env bash
dernier=${@: -1}
case "$1 $2" in
  "image inspect")
    if [[ "$*" == *org.opencontainers.image.revision* ]]; then
      case "$dernier" in
        *30c85e8*|*17a16626*) printf '%s\n' "$M_CAND_COMMIT" ;;
        *6f21b85*|*b5aacb78*) printf '%s\n' "$M_BASE_COMMIT" ;;
        *) exit 1 ;;
      esac
    elif [[ "$*" == *RepoDigests* ]]; then
      printf '%s\n' "$dernier"
    else
      case "$dernier" in
        *30c85e8*|*17a16626*) printf '%s\n' "$M_STUB_CAND_CFG" ;;
        *6f21b85*|*b5aacb78*) printf '%s\n' "$M_STUB_BASE_CFG" ;;
        *) exit 1 ;;
      esac
    fi
    exit 0 ;;
  "tag "*) exit 0 ;;
  "version --format") printf '1.48\n'; exit 0 ;;
  "save --platform")
    out=$5; d=$(dirname "$out")/.cale-save-m; rm -rf "$d"; mkdir -p "$d/blobs/sha256"
    case "$dernier" in
      *30c85e8*) cfg='{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["sha256:d1m"]}}' ;;
      *6f21b85*) cfg='{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["sha256:d1l"]}}' ;;
      *) exit 1 ;;
    esac
    ch=$(printf '%s' "$cfg" | sha256sum | cut -d' ' -f1); printf '%s' "$cfg" > "$d/blobs/sha256/$ch"
    man=$(printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","config":{"mediaType":"application/vnd.oci.image.config.v1+json","digest":"sha256:%s","size":%d},"layers":[]}' "$ch" "${#cfg}")
    mh=$(printf '%s' "$man" | sha256sum | cut -d' ' -f1); printf '%s' "$man" > "$d/blobs/sha256/$mh"
    printf '{"schemaVersion":2,"manifests":[{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"sha256:%s","size":%d,"platform":{"architecture":"amd64","os":"linux"}}]}' "$mh" "${#man}" > "$d/index.json"
    printf '[{"Config":"blobs/sha256/%s","RepoTags":["%s"],"Layers":[]}]' "$ch" "$dernier" > "$d/manifest.json"
    tar -C "$d" -cf "$out" index.json manifest.json blobs && rm -rf "$d"
    exit 0 ;;
esac
exit 1
CALE
chmod 755 "$W2/cale-m/docker"
# Run top-level bundle.sh with RUN_J_VARIANT=m and BENCH_ZONE=fr-par-2 through the baseline-config gate,
# AND run with a patched copy of bundle.sh (only the baseline config hash swapped to match the stub OCI tar)
# so the full top-level path runs end-to-end including manifest, 8 user-datas, collector-m*.json, secret scan, and manifest-verify.
M_REAL_BASE_CFG=sha256:$(printf '%s' "$M_BASE_CFG_JSON" | sha256sum | cut -d' ' -f1)
MATCHID_ROOT=$(cd -- "$B/../../.." && pwd)
sed -e "s/$M_BASE_CFG/$M_REAL_BASE_CFG/" \
    -e "s|^B=\$(cd -- .*|B=$B|" \
    -e "s|^MATCHID_SRC=\$(cd -- .*|MATCHID_SRC=$MATCHID_ROOT|" \
    "$BUNDLE_SH" > "$W2/bundle-m-test.sh"
chmod 755 "$W2/bundle-m-test.sh"
BM=$W2/bundle-m-top
# m_fleet_image_guard exige l'image ES (slots m-build-es, m-es, m-g1), que la
# fixture de base ne porte pas.
M_PREV=$W2/prev-m
cp -a "$H_PREV" "$M_PREV"
head -c 4096 /dev/urandom > "$M_PREV/inputs/images/es.tar"
jq --arg sha "$(sha256sum "$M_PREV/inputs/images/es.tar" | cut -d' ' -f1)" '
  .images += [.images[0] + {ref:"campaign-v1/es:8.6.1", tag:"campaign-v1/es:8.6.1", file:"images/es.tar", roles:["b"], sha256:$sha}]
  | .files = ((.files + [{path:"images/es.tar", bytes:4096, sha256:$sha}]) | sort_by(.path))' \
  "$H_PREV/manifest.json" > "$M_PREV/manifest.json"
m_top() { # m_top <bundle.sh> <bundle> <reprise> [VAR=valeur...]
  local script=$1 out=$2 prev=$3; shift 3
  env M_CAND_COMMIT="$M_CAND_COMMIT" M_BASE_COMMIT="$M_BASE_COMMIT" \
  M_STUB_CAND_CFG=$M_REAL_CAND_CFG M_STUB_BASE_CFG=$M_REAL_BASE_CFG \
  PATH="$W2/cale-m:$PATH" BENCH_CACHE=$BC ORACLE=$ORACLE_FAKE \
  CORPUS="$W2/h-corpus" BUNDLE="$out" \
  RUN_J_VARIANT=m BENCH_ZONE=fr-par-2 M_SURCH_CONFIG="$M_REAL_CAND_CFG" \
  REPLAY_PACK_SHA256=153b33cda5a45bf1e2ff7aaf6bd2899a1fea38701f84da17519cef8238758d18 "$@" \
  timeout 280 bash "$script" \
    --reuse="$prev" --new-surch --require=j --user-data=j --base-prefix=campaign-v1 \
    --surch-env="$B/surch-env-c.json" --no-upload
}
m_top "$W2/bundle-m-test.sh" "$BM" "$M_PREV" > "$W2/run-m-top.log" 2>&1
rc_mt=$?
if [ "$rc_mt" -eq 0 ] \
   && [ -s "$BM/manifest.json" ] && [ -s "$BM/collector-m.json" ] && [ -s "$BM/collector-m-fleet.json" ] \
   && jq -e '.zone == "fr-par-2"' "$BM/collector-m.json" >/dev/null \
   && jq -e '.zone == "fr-par-2" and .fallback_zones == ["fr-par-1", "fr-par-3"] and (.slots | length == 8) and all(.slots[]; .zone == "fr-par-2")' "$BM/collector-m-fleet.json" >/dev/null \
   && [ "$(ls "$BM"/user-data-m-*.sh | wc -l)" -eq 8 ]; then
  ok "top-level RUN_J_VARIANT=m flow succeeds end-to-end with BENCH_ZONE=fr-par-2 (8 user-datas, collector-m*.json, manifest-verify)"
else
  fail "top-level RUN_J_VARIANT=m flow failed (rc=$rc_mt: $(tail -5 "$W2/run-m-top.log"))"
fi

# Garde-fou des images : un slot sans image, ou sans l'image de son moteur, arrête
# la préparation en nommant le slot, et rien n'est publié.
grep -q 'images du slot m-build-es ' "$W2/run-m-top.log" && [ "$(grep -c 'images du slot ' "$W2/run-m-top.log")" -eq 8 ] \
  && ok "garde-fou des images : les 8 slots contrôlés" || fail "garde-fou des images : slots non contrôlés"
m_top "$W2/bundle-m-test.sh" "$W2/bundle-m-noes" "$H_PREV" > "$W2/run-m-noes.log" 2>&1
[ $? -ne 0 ] && grep -q 'FAIL: slot m-build-es : ' "$W2/run-m-noes.log" && [ ! -e "$W2/bundle-m-noes" ] \
  && ok "image ES absente du manifeste : préparation refusée, slot m-build-es nommé" \
  || fail "image ES absente non détectée ($(tail -2 "$W2/run-m-noes.log"))"
sed 's/|1|surch-candidate|ingest/|1|surch-w30|ingest/' "$W2/bundle-m-test.sh" > "$W2/bundle-m-badfilter.sh"
m_top "$W2/bundle-m-badfilter.sh" "$W2/bundle-m-badfilter" "$M_PREV" M_BUILD_SLOTS=m-build-w30 > "$W2/run-m-badfilter.log" 2>&1
[ $? -ne 0 ] && grep -q 'FAIL: slot m-build-w30 : .*engine_filter=surch-w30' "$W2/run-m-badfilter.log" && [ ! -e "$W2/bundle-m-badfilter" ] \
  && ok "filtre surch-w30 (run mm3) : préparation refusée, slot m-build-w30 nommé" \
  || fail "filtre surch-w30 non détecté ($(tail -2 "$W2/run-m-badfilter.log"))"

# Exercise the actual writers with the existing fixture archives, including
# their hashes, generated dry run, image guard and final rename.
check_rendered_w30() {
  local dst=$W2/bundle-mm3-rendered p user sha
  m_top "$W2/bundle-m-test.sh" "$dst" "$M_PREV" S3_PREFIX=campaign-v1-mm3 \
    M_BUILD_SLOTS=m-build-w30 M_CAND_DIGEST="$M_CAND_DIGEST" M_BASE_DIGEST="$M_BASE_DIGEST" \
    > "$W2/render-mm3.log" 2>&1 || return 1
  p=$(jq -er '.runM.s3Prefix' "$dst/manifest.json") || return 1
  [[ $p =~ ^campaign-v1-mm3-[0-9]{8}t[0-9]{6}z-[0-9a-f-]{36}$ ]] || return 1
  user=$dst/user-data-m-build-w30.sh
  sha=$(sha256sum "$user" | cut -d' ' -f1) || return 1
  jq -e --arg p "$p" '.reuse.s3Layers.prefix==$p and .runM.dataprepInputPrefix=="campaign-v1-m/dataprep-input"' "$dst/manifest.json" >/dev/null &&
    grep -Fxq "export MANIFEST_SHA256=$(sha256sum "$dst/manifest.json" | cut -d' ' -f1)" "$user" &&
    grep -Fxq "export S3_PREFIX=$p" "$user" &&
    grep -Fxq 'export VM_DISK_GB=150' "$user" &&
    grep -Fxq 'export M_DATAPREP_INPUT_PREFIX=campaign-v1-m/dataprep-input' "$user" &&
    jq -e --arg p "$p" '.prefix==$p' "$dst/collector-m.json" >/dev/null &&
    jq -e --arg p "$p" --arg sha "$sha" '.prefix==$p and (.slots|length)==1 and
      (.slots[0] | .slot=="m-build-w30" and .disk_gb==150 and .user_data_sha256==$sha)' \
      "$dst/collector-m-fleet.json" >/dev/null
}
if check_rendered_w30; then
  ok "w30 final manifest, user-data, disk size, stable inputs and collectors agree"
else
  fail "w30 rendered bundle mismatch (render-mm3.log)"
fi

# ---- PREP-LOTB: M_BUILD_SLOTS + one-variable candidate switch --------------
log "PREP-LOTB: M_BUILD_SLOTS & one-variable candidate switch"
if (
  set -Eeuo pipefail
  die() { echo "DIE: $*" >&2; exit 1; }
  eval "$(awk '/^m_validate_build_slots\(\) \{/,/^\}/; /^m_build_slot_enabled\(\) \{/,/^\}/; /^m_fleet_slot_specs\(\) \{/,/^\}/' "$BUNDLE_SH")"
  SURCH_IMAGE_COMMIT=1111111111111111111111111111111111111111
  SURCH_BASELINE_COMMIT=3dbf467b6cbde9339c3201a989d9e36026acdce8
  RUN_MAX_BUILD_M=4800
  RUN_MAX_M=2400
  M_BUILDERS_ONLY=1
  M_BUILD_SLOTS=m-build-cand,m-build-base
  specs=$(m_fleet_slot_specs)
  [ "$(printf '%s\n' "$specs" | wc -l)" -eq 2 ]
  printf '%s\n' "$specs" | grep -q '^m-build-cand|.*|m-surch-1111111|'
  printf '%s\n' "$specs" | grep -q '^m-build-base|.*|m-surch-3dbf467|'
  ! printf '%s\n' "$specs" | grep -q '^m-build-es|'
  ! (M_BUILD_SLOTS=m-build-bogus m_validate_build_slots) 2>/dev/null
  ! (M_BUILD_SLOTS=m-build-cand,m-build-cand m_validate_build_slots) 2>/dev/null
  ! (M_BUILD_SLOTS="" m_validate_build_slots) 2>/dev/null
) > "$W2/lotb-slots.log" 2>&1; then
  ok "PREP-LOTB: M_BUILD_SLOTS filters builder slots to 2 surch slots and rejects invalid/dup/empty"
else
  fail "PREP-LOTB: M_BUILD_SLOTS check failed ($(cat "$W2/lotb-slots.log" 2>/dev/null || true))"
fi

# One-variable candidate switch validation (digest without commit, invalid digest, short commit)
if ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mi M_CAND_DIGEST="sha256:$(printf 'a%.0s' {1..64})" BUNDLE="$W2/lotb-no-commit" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/lotb-nc.log" 2>&1) \
   && grep -q 'M_CAND_COMMIT must be a 40-hex OCI revision commit' "$W2/lotb-nc.log" \
   && ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mi M_CAND_COMMIT="$(printf 'b%.0s' {1..40})" BUNDLE="$W2/lotb-no-digest" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/lotb-nd.log" 2>&1) \
   && grep -q 'M_CAND_DIGEST must be sha256:<64 hex>' "$W2/lotb-nd.log" \
   && ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mi-lotb M_CAND_DIGEST="sha256:$(printf 'a%.0s' {1..64})" M_CAND_COMMIT="abc1234" BUNDLE="$W2/lotb-short" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/lotb-sh.log" 2>&1) \
   && grep -q 'M_CAND_COMMIT must be a 40-hex OCI revision commit' "$W2/lotb-sh.log" \
   && ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mlb M_CAND_DIGEST="sha256:$(printf 'a%.0s' {1..64})" M_CAND_COMMIT="abc1234" BUNDLE="$W2/lotb-mlb" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/lotb-mlb.log" 2>&1) \
   && grep -q 'M_CAND_COMMIT must be a 40-hex OCI revision commit' "$W2/lotb-mlb.log" \
   && ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mlb M_EXPECTED_DOCS=0 BUNDLE="$W2/lotb-exp0" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/lotb-exp0.log" 2>&1) \
   && grep -q 'M_EXPECTED_DOCS must be a positive integer' "$W2/lotb-exp0.log" \
   && ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mlc M_BASE_DIGEST="sha256:$(printf 'c%.0s' {1..64})" BUNDLE="$W2/mlc-base-nc" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/mlc-base-nc.log" 2>&1) \
   && grep -q 'M_BASE_COMMIT must be a 40-hex OCI revision commit' "$W2/mlc-base-nc.log" \
   && ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mlc M_BASE_COMMIT="$(printf 'd%.0s' {1..40})" BUNDLE="$W2/mlc-base-nd" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/mlc-base-nd.log" 2>&1) \
   && grep -q 'M_BASE_DIGEST must be sha256:<64 hex>' "$W2/mlc-base-nd.log" \
   && ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mlc M_CAND_LABEL='bad;label' BUNDLE="$W2/mlc-bad-label" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/mlc-bad-label.log" 2>&1) \
   && grep -q 'M_CAND_LABEL must match' "$W2/mlc-bad-label.log"; then
  ok "PREP-LOTB/MLC: bundle.sh validates M_CAND_*/M_BASE_* pairs, labels, M_EXPECTED_DOCS, and allows campaign-v1-mi*/mlb/mlc prefixes"
else
  fail "PREP-LOTB/MLC: M_CAND_*/M_BASE_*/label/M_EXPECTED_DOCS validation failed"
fi

# Static check: rehearse-dataprep-proxy.mjs excluded from bundle, surch-log-sanitize.mjs included
if grep -q 'rehearse-dataprep-proxy.mjs' "$BUNDLE_SH" \
   && ! grep -q 'surch-log-sanitize.mjs' "$BUNDLE_SH" \
   && [ -f "$B/surch-log-sanitize.mjs" ]; then
  ok "PREP-LOTB: surch-log-sanitize.mjs ships in bundle; rehearse-dataprep-proxy.mjs excluded"
else
  fail "PREP-LOTB: bundle script inclusion mismatch"
fi

# PREP-M3: scaling slots m-build-w1/w8/w30, per-slot writer config, per-slot timeout, no-baseline check
if (
  set -Eeuo pipefail
  eval "$(awk '
    /^m_build_slot_timeout_s\(\) \{/,/^\}/
    /^m_build_slot_dataprep_config\(\) \{/,/^\}/
    /^m_needs_baseline_image\(\) \{/,/^\}/
    /^m_build_slot_configs_json\(\) \{/,/^\}/
    /^m_fleet_slot_budget\(\) \{/,/^\}/
    /^m_validate_build_slots\(\) \{/,/^\}/
    /^m_build_slot_enabled\(\) \{/,/^\}/
    /^m_fleet_slot_specs\(\) \{/,/^\}/
    /^m_fleet_budget_check\(\) \{/,/^\}/
  ' "$BUNDLE_SH")"
  die() { echo "DIE: $*" >&2; exit 1; }
  BENCH_CACHE="$W2/mm3-cache"
  SURCH_IMAGE_COMMIT=ee3a54b4f751268a6a5667a7596b1e909eef654b
  SURCH_BASELINE_COMMIT=3dbf467b6cbde9339c3201a989d9e36026acdce8
  RUN_MAX_BUILD_M=4800
  RUN_MAX_M=2400
  M_BUILDERS_ONLY=1
  M_BUILD_SLOTS=m-build-w1,m-build-w8,m-build-w30
  specs=$(m_fleet_slot_specs)
  [ "$(printf '%s\n' "$specs" | wc -l)" -eq 3 ]
  printf '%s\n' "$specs" | grep -q '^m-build-w1|0|PRO2-L|150|build|surch-w1|m-surch-ee3a54b-w1|'
  printf '%s\n' "$specs" | grep -q '^m-build-w8|0|PRO2-L|150|build|surch-w8|m-surch-ee3a54b-w8|'
  printf '%s\n' "$specs" | grep -q '^m-build-w30|0|PRO2-L|150|build|surch-w30|m-surch-ee3a54b-w30|'
  # Les trois slots chargent l'image candidate (engine_filter = 9e champ).
  [ "$(printf '%s\n' "$specs" | cut -d'|' -f9 | sort -u)" = surch-candidate ]
  ! m_needs_baseline_image
  [ "$(m_build_slot_dataprep_config m-build-w1)" = "1|3|5|M3 1w|2700" ]
  [ "$(m_build_slot_dataprep_config m-build-w8)" = "8|10|12|M3 8w|2700" ]
  [ "$(m_build_slot_dataprep_config m-build-w30)" = "30|32|34|M3 30w|2700" ]
  m_fleet_budget_check
  cfgs=$(m_build_slot_configs_json)
  jq -e '."m-build-w1".esThreads==1 and ."m-build-w1".recipeThreads==3 and ."m-build-w1".recipeQueue==5 and ."m-build-w1".label=="M3 1w" and ."m-build-w1".timeoutS==2700
    and ."m-build-w8".esThreads==8 and ."m-build-w8".recipeThreads==10 and ."m-build-w8".recipeQueue==12 and ."m-build-w8".label=="M3 8w" and ."m-build-w8".timeoutS==2700
    and ."m-build-w30".esThreads==30 and ."m-build-w30".recipeThreads==32 and ."m-build-w30".recipeQueue==34 and ."m-build-w30".label=="M3 30w" and ."m-build-w30".timeoutS==2700' <<< "$cfgs" >/dev/null
  # LOW 4: empty numeric fields in m_build_slot_configs_json serialize cleanly to null via --arg
  cfgs_empty=$(m_build_slot_dataprep_config() { printf '|||empty-test|\n'; }; M_BUILD_SLOTS_LIST="m-build-cand" m_build_slot_configs_json)
  jq -e '."m-build-cand".esThreads==null and ."m-build-cand".recipeThreads==null and ."m-build-cand".recipeQueue==null and ."m-build-cand".label=="empty-test" and ."m-build-cand".timeoutS==null' <<< "$cfgs_empty" >/dev/null
  # Per-slot timeout override validated by budget check
  M_DATAPREP_TIMEOUT_S_W1=2000
  [ "$(m_build_slot_timeout_s m-build-w1 2700)" = "2000" ]
  [ "$(m_build_slot_timeout_s m-build-w8 2700)" = "2700" ]
  ! (M_DATAPREP_TIMEOUT_S_W1=99999 m_fleet_budget_check) 2>/dev/null
  # campaign-v1-mm3 prefix accepted
  ! (RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mm3 M_CAND_DIGEST="sha256:$(printf 'a%.0s' {1..64})" M_CAND_COMMIT="short" BUNDLE="$W2/mm3-bad" \
        timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/mm3-bad.log" 2>&1)
  grep -q 'M_CAND_COMMIT must be a 40-hex OCI revision commit' "$W2/mm3-bad.log"
  # Prefix allocation runs before candidate validation and never contacts S3.
  fresh=$(sed -n 's/.*fresh S3_PREFIX=//p' "$W2/mm3-bad.log")
  [[ $fresh =~ ^campaign-v1-mm3-[0-9]{8}t[0-9]{6}z-[0-9a-f-]{36}$ ]] || exit 1
  RUN_J_VARIANT=m S3_PREFIX=campaign-v1-mm3 M_CAND_DIGEST="sha256:$(printf 'a%.0s' {1..64})" M_CAND_COMMIT=short BUNDLE="$W2/mm3-again" \
    timeout 30 "$BUNDLE_SH" --require=j --user-data=j --new-surch --base-prefix=campaign-v1 --no-upload > "$W2/mm3-again.log" 2>&1 || true
  second=$(sed -n 's/.*fresh S3_PREFIX=//p' "$W2/mm3-again.log")
  [[ -n $second && $second != "$fresh" ]] || exit 1
  for item in mi:lotb-nc mlb:lotb-mlb mlc:mlc-base-nc; do
    grep -Eq "fresh S3_PREFIX=campaign-v1-${item%:*}-[0-9]{8}t[0-9]{6}z-[0-9a-f-]{36}$" \
      "$W2/${item#*:}.log" || exit 1
  done
  if grep -q 'fresh S3_PREFIX' "$W2/lotb-sh.log"; then exit 1; fi
) > "$W2/mm3-slots.log" 2>&1; then
  ok "PREP-M3: m-build-w1/w8/w30 slots, writer configs, per-slot timeout budget, no-baseline check, and campaign-v1-mm3 prefix"
else
  fail "PREP-M3: m-build-w1/w8/w30 check failed ($(cat "$W2/mm3-slots.log" 2>/dev/null || true))"
fi

if [ "$RC" -eq 0 ]; then
  printf 'PASS bundle.test.sh (%s)\n' "$W"
else
  printf 'FAIL bundle.test.sh — voir %s\n' "$W"
fi
exit "$RC"
