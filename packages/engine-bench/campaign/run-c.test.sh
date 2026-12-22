#!/usr/bin/env bash
# run-c.test.sh — recette de run-c.sh (VM C) sans conteneur, sans VM, sans S3.
# Référence : tmp/studies/es-to-rust/campaign-v1/run-c-readme.md.
#
# Ce que la recette prouve :
#   1. lecture (`bash -n`), `--help`, argument inconnu (sortie 2) ;
#   2. `--dry-run` : plan complet dans l'ordre de la VM C, aucune commande docker
#      autre que le réseau, aucune archive ; échelle ES en DERNIER ;
#   3. contrat de preuve (`expected-files-c.txt`) : échoue sur $OUT vide, passe
#      quand chaque motif existe, `--check-expected` n'écrit rien ;
#   4. jq 1.7 : aucune valeur d'objet avec un opérateur binaire hors parenthèses
#      dans les scripts de campagne (analysis-b : forme jq 1.8 seule) ;
#   5. env surch : lu dans le manifeste (SURCH_IDMAP_DISK), appliqué une fois à
#      chaque conteneur surch, bascules refusées, SOURCE_FETCH_PROFILE retirée ;
#   6. démarrage à froid : tous les moteurs arrêtés AVANT le vidage du cache,
#      conteneur neuf APRÈS ; preuve de cache compté au cgroup ;
#   7. jambe de charge par rounds : rapport fusionné à chaque round fini, délai
#      = `slow` (jamais `fail`), erreurs = `fail`, échéance = `deadline` ;
#   8. échelles : dichotomie ES (plancher encadré lu par verdict.mjs),
#      descente surch, arrêt sur échéance, jambe non servie, bas de grille ;
#   9. palier réel (faux docker/curl/tsx) : statut, cache, délai plafonné.
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/.
set -uo pipefail

C=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$C/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$C/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-run-c}
IN=$W/in
RUN=$W/run
OUT=$W/out

log() { printf '[run-c.test] %s\n' "$*"; }
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
RC=0

rm -rf "$W"
mkdir -p "$IN" "$RUN" "$OUT" "$W/bin" "$W/state"

c() {
  BENCH_IN="$IN" BENCH_OUT="$OUT" BENCH_RUN="$RUN" timeout 120 bash "$C/run-c.sh" "$@"
}

# ---- 1. lecture, aide, argument inconnu ------------------------------------
log "cas 1 : bash -n, --help, argument inconnu"
bash -n "$C/run-c.sh" 2> "$W/syntax.log" && ok "bash -n" || fail "bash -n (voir $W/syntax.log)"
if c --help > "$W/help.txt" 2>&1; then ok "--help sort en 0"; else fail "--help ne sort pas en 0"; fi
for motif in 'es-squeeze' 'surch-snapshot' 'restored-parity' '--es-ladder-mode' '--surch-ladder-mode' 'bottom-first' '--check-expected' 'drop_caches' 'load-merge.mjs'; do
  grep -qF -- "$motif" "$W/help.txt" && ok "aide : $motif documenté" || fail "aide : $motif absent"
done
grep -qF 'set -Eeuo' "$W/help.txt" && fail "aide : fuite du corps du script" || ok "aide : bornée au commentaire d'en-tête"
c --pas-un-drapeau > "$W/bad.out" 2> "$W/bad.err"; rc=$?
[ "$rc" -eq 2 ] && grep -q 'usage :' "$W/bad.err" && ok "argument inconnu : sortie 2 et usage" || fail "argument inconnu : rc=$rc"
c --surch-ladder-mode=hasard > /dev/null 2> "$W/bad2.err"; rc=$?
[ "$rc" -eq 2 ] && ok "mode d'échelle inconnu : sortie 2" || fail "mode d'échelle inconnu : rc=$rc"
c --ladder-es="4096 abc" > /dev/null 2>&1; rc=$?
[ "$rc" -eq 2 ] && ok "palier non entier refusé (sortie 2)" || fail "palier non entier : rc=$rc"

# ---- 2. plan à blanc -------------------------------------------------------
log "cas 2 : --dry-run"
c --dry-run > "$W/dry.out" 2> "$W/dry.err"; rc=$?
[ "$rc" -eq 0 ] && ok "--dry-run sort en 0" || fail "--dry-run sort en $rc (voir $W/dry.err)"
ordre=$(jq -r 'select(.phase != null) | .phase' "$OUT/dry-run.txt" 2>/dev/null | grep -vE '^(sampler-on|load-corpus|load-driver)$' | tr '\n' ' ')
attendu='ingest idle parity es-load surch-load squeeze-surch-3072 squeeze-surch-2560 squeeze-surch-2048 squeeze-surch-1536 surch-service surch-snapshot surch-restore surch-restored-load restored-parity es-squeeze squeeze-es-4096 squeeze-es-3584 squeeze-es-3072 squeeze-es-2560 squeeze-es-2048 squeeze-es-1536 squeeze-es-1024 squeeze-es-512 pack '
[ "$ordre" = "$attendu" ] && ok "ordre de la VM C (surch d'abord, échelle ES en dernier)" || fail "ordre : $ordre"
jq -s -e 'map(select(.plan != null)) | length == 1 and (.[0].plan | .role == "c" and .ladder_es_mode == "bisect" and .ladder_surch_mode == "bottom-first"
       and .ladder_es == [4096,3584,3072,2560,2048,1536,1024,512] and .ladder_surch == [3072,2560,2048,1536]
       and .leg_cap_s == 5400 and .rounds == 3 and .restored_rounds == 1
       and (.runner_deadline_s >= 17690 and .runner_deadline_s <= 17700))' "$OUT/dry-run.txt" > /dev/null 2>&1 \
  && ok "plan : rôle c, échelles, plafond de jambe 90 min, échéance 18900 − 1200 s" || fail "plan : $(jq -c 'select(.plan != null)' "$OUT/dry-run.txt" 2>/dev/null)"
grep -E '^DRY docker' "$W/dry.err" | grep -v 'network create' > "$W/dry-docker.txt"
[ ! -s "$W/dry-docker.txt" ] && ok "--dry-run : aucune commande docker hors réseau" || fail "--dry-run : $(head -2 "$W/dry-docker.txt")"
ls "$OUT"/*.tar.zst > /dev/null 2>&1 && fail "--dry-run : archive produite" || ok "--dry-run : aucune archive"
[ ! -f "$OUT/phases.ndjson" ] && ok "--dry-run : phases.ndjson non écrit" || fail "--dry-run : phases.ndjson écrit"

# ---- 3. contrat de preuve --------------------------------------------------
log "cas 3 : expected-files-c.txt et --check-expected"
rm -rf "$OUT"; mkdir -p "$OUT"
c --check-expected > /dev/null 2> "$W/ce1.err"; rc=$?
[ "$rc" -eq 1 ] && ok "OUT vide : --check-expected sort en 1" || fail "OUT vide : rc=$rc"
grep -q 'expected-files-c.txt' "$W/ce1.err" && ok "la liste citée est expected-files-c.txt" || fail "liste citée : $(grep 'manquants' "$W/ce1.err")"
while IFS= read -r ligne; do
  case "$ligne" in ''|'#'*) continue ;; esac
  f=$OUT/${ligne//\*/x}
  mkdir -p "$(dirname "$f")"; printf '{}\n' > "$f"
done < "$C/expected-files-c.txt"
c --check-expected > /dev/null 2> "$W/ce2.err"; rc=$?
[ "$rc" -eq 0 ] && ok "chaque motif présent : --check-expected sort en 0" || fail "motifs présents : rc=$rc ($(grep absent "$W/ce2.err" | head -2))"
[ "$(cat "$OUT/phases.ndjson")" = '{}' ] && [ ! -f "$OUT/dry-run.txt" ] && [ "$(cat "$OUT/phase" 2>/dev/null)" = "" ] && ok "--check-expected n'écrit rien" || fail "--check-expected a écrit"
for f in squeeze-es.json squeeze-surch.json load-es-rounds.json surch-env.json cache-vidages.txt corpus-guard.json surch-index-reopen.json surch-readonly.json corpus-guard-observed.json; do
  grep -qx "$f" "$C/expected-files-c.txt" && ok "contrat : $f exigé" || fail "contrat : $f absent"
done
grep -q 'cache-on' "$C/expected-files-c.txt" && fail "contrat : jambe caches ouverts encore exigée" || ok "contrat : aucune jambe caches ouverts"

# ---- 4. jq 1.7 --------------------------------------------------------------
log "cas 4 : syntaxe jq 1.7 dans les scripts de campagne"
cat > "$W/jq17.mjs" <<'NODE'
// Valeur d'objet jq 1.7 : Term, `|` de Terms ou négation. Un opérateur binaire
// (/ * + - % == != < <= > >= // and or) au niveau 0 d'une valeur est la forme
// jq 1.8 seule (analysis-b : run-b.sh snapshot/restauration). On ne lit que les
// chaînes entre apostrophes (programmes jq du shell).
import { readFileSync } from 'node:fs';
const OPS = /^(\/\/|==|!=|<=|>=|and\b|or\b|[-+*/%<>])/;
function valeurFautive(src, i) {
  let prof = 0, motsIf = 0, debut = true;
  for (; i < src.length; i += 1) {
    const c = src[i];
    if (c === '"') { i += 1; while (i < src.length && src[i] !== '"') { if (src[i] === '\\') i += 1; i += 1; } debut = false; continue; }
    if ('([{'.includes(c)) { prof += 1; debut = false; continue; }
    if (')]}'.includes(c)) { if (prof === 0) return null; prof -= 1; continue; }
    if (prof > 0) continue;
    const reste = src.slice(i);
    const mot = /^[A-Za-z_$][A-Za-z0-9_]*/.exec(reste);
    if (mot) {
      if (mot[0] === 'if' || mot[0] === 'reduce' || mot[0] === 'foreach' || mot[0] === 'try') motsIf += mot[0] === 'if' ? 1 : 0;
      if (mot[0] === 'end' && motsIf > 0) motsIf -= 1;
      i += mot[0].length - 1; debut = false; continue;
    }
    if (c === ',' && motsIf === 0) return null;
    if (/\s/.test(c)) continue;
    if (c === '|') { debut = true; continue; }
    if (motsIf > 0) continue;
    const op = OPS.exec(reste);
    if (op) {
      if (op[0] === '-' && debut) { debut = false; continue; }
      if (op[0] === '%' && /^%[-0-9.]*[a-z]/.test(reste)) continue; // format printf, pas un modulo jq
      if (op[0] === '-' && /^-[A-Za-z]/.test(reste) && /[A-Za-z0-9_]$/.test(src.slice(0, i))) continue;
      return op[0];
    }
    debut = false;
  }
  return null;
}
export function fautes(texte) {
  const out = [];
  const chaines = [];
  for (let i = 0; i < texte.length; i += 1) {
    if (texte[i] === '#' && (i === 0 || /\s/.test(texte[i - 1]))) { while (i < texte.length && texte[i] !== '\n') i += 1; continue; }
    if (texte[i] === '"' ) { i += 1; while (i < texte.length && texte[i] !== '"') { if (texte[i] === '\\') i += 1; i += 1; } continue; }
    if (texte[i] === "'") { const j = texte.indexOf("'", i + 1); if (j < 0) break; chaines.push([i + 1, texte.slice(i + 1, j)]); i = j; }
  }
  for (const [pos, s] of chaines) {
    if (!s.includes('{') || !s.includes(':')) continue;
    const re = /[{,]\s*([A-Za-z_][A-Za-z0-9_]*|"[^"]*"|\$[A-Za-z_][A-Za-z0-9_]*)\s*:(?![:=-])/g;
    let m;
    while ((m = re.exec(s))) {
      const op = valeurFautive(s, m.index + m[0].length);
      if (op) out.push({ ligne: texte.slice(0, pos + m.index).split('\n').length, cle: m[1], op });
    }
  }
  return out;
}
const fichiers = process.argv.slice(2);
let n = 0;
for (const f of fichiers) {
  if (f === '--controle') continue;
  for (const faute of fautes(readFileSync(f, 'utf8'))) { n += 1; console.log(`${f}:${faute.ligne}: valeur de « ${faute.cle} » avec « ${faute.op} » hors parenthèses`); }
}
process.exit(n ? 1 : 0);
NODE
printf "%s\n" "jq -nc --argjson ms 1 '{index:\$index, wall_s:((\$ms / 1000) * 10 | round) / 10, snapshot_ms:\$ms}'" > "$W/jq18-temoin.sh"
printf "%s\n" "jq -nc --argjson ms 1 '{index:\$index, wall_s:(((\$ms / 1000) * 10 | round) / 10), n:(.a // 0), s:(if \$x == 1 then 2 else 3 end), k:-1, p:.a | length}'" > "$W/jq17-temoin.sh"
node "$W/jq17.mjs" "$W/jq18-temoin.sh" > "$W/jq18-temoin.out" 2>&1 \
  && fail "scanner : la forme jq 1.8 du snapshot de B' n'est pas vue" \
  || { grep -q 'wall_s' "$W/jq18-temoin.out" && ok "scanner : forme jq 1.8 de B' détectée (témoin)" || fail "scanner : témoin mal lu ($(cat "$W/jq18-temoin.out"))"; }
node "$W/jq17.mjs" "$W/jq17-temoin.sh" > "$W/jq17-temoin.out" 2>&1 \
  && ok "scanner : formes jq 1.7 acceptées (parenthèses, if…end, négation, pipe)" || fail "scanner : faux positif ($(cat "$W/jq17-temoin.out"))"
# Scripts de campagne (les recettes portent des témoins volontaires).
mapfile -t scripts < <(ls "$C"/*.sh | grep -v '[.]test[.]sh$')
if node "$W/jq17.mjs" "${scripts[@]}" > "$W/jq17-scan.out" 2>&1; then
  ok "aucune valeur d'objet jq 1.8 seule dans campaign/*.sh (${#scripts[@]} scripts hors recettes)"
else
  fail "formes jq 1.8 : $(head -3 "$W/jq17-scan.out" | tr '\n' ' ')"
fi
if command -v jq > /dev/null; then
  jq -nc --argjson ms 180812 '{wall_s:((($ms / 1000) * 10 | round) / 10)}' | grep -q '"wall_s":180.8' \
    && ok "jq local : filtre corrigé → 180.8" || fail "jq local : filtre corrigé mal évalué"
fi

# ---- outillage des cas fonctionnels ----------------------------------------
cat > "$W/bin/docker" <<'SH'
#!/usr/bin/env bash
# Faux docker : état « en marche » par conteneur dans $W/state, journal des appels.
printf '%s\n' "$*" >> "$W/docker.log"
case "$1" in
  inspect)
    fmt=$3; name=${4:-}
    case "$fmt" in
      '{{.State.Running}}') cat "$W/state/$name" 2>/dev/null || { echo absent; exit 1; } ;;
      '{{.State.OOMKilled}}') cat "$W/state/$name.oom" 2>/dev/null || echo false ;;
      '{{.Id}}') echo "id-$name" ;;
      '{{.State.Running}} {{.State.OOMKilled}}') echo "$(cat "$W/state/$name" 2>/dev/null || echo false) false" ;;
      *) echo "" ;;
    esac ;;
  stop) echo false > "$W/state/${@: -1}" ;;
  rm) shift; [ "$1" = -f ] && shift; rm -f "$W/state/$1" ;;
  run)
    name=''; prev=''; vol=''
    for a in "$@"; do [ "$prev" = --name ] && name=$a; [ "$prev" = -v ] && vol=${a%%:*}; prev=$a; done
    # Empreinte de volume (bundle 19) : la liste vient de $W/state/fp-<volume>.
    case " $* " in *" find /data "*) cat "$W/state/fp-$vol" 2>/dev/null || exit 1; exit 0 ;; esac
    [ -n "$name" ] && echo true > "$W/state/$name"
    echo "cid-$name" ;;
  start) echo true > "$W/state/${@: -1}" ;;
  logs) cat "$W/state/${@: -1}.logs" 2>/dev/null; exit 0 ;;
  exec) cat "$W/state/proxy-$2.json" 2>/dev/null || exit 1 ;;
  *) : ;;
esac
exit 0
SH
cat > "$W/bin/curl" <<'SH'
#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in
    */_count*) printf '{"count":%s}\n' "${FAKE_COUNT:-10}"; exit 0 ;;
    */_stats/request_cache*) printf '{"_all":{"total":{"request_cache":{"hit_count":0}}}}\n'; exit 0 ;;
  esac
done
printf '{}\n'
exit 0
SH
cat > "$W/bin/tsx" <<'SH'
#!/usr/bin/env bash
# Faux pilote : une ligne de $W/tsx-plan par invocation (ok | err | timeout).
printf '%s\n' "$*" >> "$W/tsx.log"
n=$(wc -l < "$W/tsx.log")
mode=$(sed -n "${n}p" "$W/tsx-plan" 2>/dev/null); mode=${mode:-ok}
out=''; prev=''
for a in "$@"; do [ "$prev" = --out ] && out=$a; prev=$a; done
[ "$mode" = timeout ] && exit 124
errs=0; [ "$mode" = err ] && errs=3
p95=$(( 10 * n ))
cat > "$out" <<JSON
{"schema":"surch.bench.deces_backend_load.v1","index":"deces","rounds":1,
 "search":{"wall_ms":1000,"qps":100,"all":{"count":100,"errors":$errs,"p50_ms":5,"p95_ms":$p95,"p99_ms":$p95,"max_ms":$p95},"forms":{}},
 "link":{"wall_ms":500,"rows":500,"rows_per_s":1000,"all":{"count":10,"errors":0,"p50_ms":5,"p95_ms":9,"p99_ms":9,"max_ms":9},"forms":{}},
 "driver_patch":{"schema":"campaign-v1/load-driver-patch","measured_request_cache":false,"ordered_sort":null,
   "pass_probe":{"probe":"es","passes":[{"measured":true,"cache_hits_delta":0}],"measured_request_cache_hits":0}}}
JSON
[ "$errs" = 0 ] || exit 1
exit 0
SH
chmod +x "$W/bin/docker" "$W/bin/curl" "$W/bin/tsx"

# `lib '<script>'` : run-c.sh chargé en bibliothèque (RUN_C_AS_LIB=1), faux
# binaires en tête du PATH, fonctions lourdes neutralisées ; puis <script>.
lib() {
  rm -rf "$OUT" "$W/state" "$W/docker.log" "$W/tsx.log" "$W/cg-n"; mkdir -p "$OUT/run" "$W/state"
  W="$W" C="$C" PATH="$W/bin:$PATH" BENCH_IN="$IN" BENCH_OUT="$OUT" BENCH_RUN="$RUN" \
  RUN_C_AS_LIB=1 EXPECT_COUNT=10 FAKE_COUNT="${FAKE_COUNT:-10}" env ${LIB_ENV:-} timeout 120 bash -c '
    set -uo pipefail
    . "$C/run-c.sh" || exit 90
    set +e
    log() { printf "[lib] %s\n" "$*" >&2; }
    phase() { printf "%s\n" "$1" >> "$OUT/phases.txt"; }
    record_caps() { :; }
    surch_conditions_record() { :; }
    ordered_sort_snapshot() { :; }
    drop_caches() { printf "drop_caches %s\n" "$1" >> "$W/docker.log"; DROP_APPLIED=true; }
    cgroup_mem() { local n; n=$(( $(cat "$W/cg-n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$W/cg-n"; echo "{\"file\":$(( n * 100 )),\"anon\":10}"; }
    sleep() { :; }
    '"$1"'
  '
}

# ---- 5. env surch du manifeste ---------------------------------------------
log "cas 5 : env surch du manifeste (SURCH_IDMAP_DISK), bascules"
jq -n '{surch:{tag:"campaign-v1/surch:sha-16512bb", env:{status:"confirmed",
  values:{SURCH_IDMAP_DISK:"1", SURCH_POSTINGS_DISK:"1", SURCH_PORT:"9200 (conteneur restauré)", SURCH_DATA_DIR:"<volume>/data", RUST_LOG:"warn,surch_api=info"}}}}' > "$IN/manifest.json"
lib '
  surch_env_args
  printf "%s\n" "${SURCH_RUN_ENV[@]}" > "$OUT/env.txt"
  printf "%s\n" "$SURCH_ENV_REQUIRED" > "$OUT/required.txt"
  printf "%s\n" "${SURCH_MANIFEST_IGNORED[*]}" > "$OUT/ignored.txt"
  c_index_state surch-load bench-surch reopened
  c_write_surch_env_report
' 2> "$W/c5.err"
[ "$(grep -c '^SURCH_IDMAP_DISK=1$' "$OUT/env.txt")" = 1 ] && ok "SURCH_IDMAP_DISK=1 appliqué une fois à chaque conteneur surch" || fail "SURCH_IDMAP_DISK : $(grep IDMAP "$OUT/env.txt")"
[ "$(grep -c '^SURCH_POSTINGS_DISK=' "$OUT/env.txt")" = 1 ] && ok "aucun doublon -e (base ∪ manifeste)" || fail "doublon : $(grep -c POSTINGS "$OUT/env.txt")"
grep -q '^SURCH_PORT=9200$' "$OUT/env.txt" && grep -q '^SURCH_DATA_DIR=/data$' "$OUT/env.txt" \
  && ok "câblage du runner conservé (port, /data) malgré les valeurs descriptives du manifeste" || fail "câblage : $(grep -E 'PORT|DATA_DIR' "$OUT/env.txt" | tr '\n' ' ')"
grep -qw SURCH_IDMAP_DISK "$OUT/required.txt" && ok "G0 surch_env_complete : SURCH_IDMAP_DISK exigé dans chaque conteneur" || fail "SURCH_ENV_REQUIRED : $(cat "$OUT/required.txt")"
[ "$(grep -c '^RUST_LOG=' "$OUT/env.txt")" = 1 ] && grep -qx 'RUST_LOG=warn,surch_api=info' "$OUT/env.txt" \
  && ok "bundle 19 : RUST_LOG=warn,surch_api=info du manifeste appliqué une fois (remplace le RUST_LOG=warn de l'image)" || fail "RUST_LOG : $(grep RUST_LOG "$OUT/env.txt" | tr '\n' ' ')"
grep -qw RUST_LOG "$OUT/required.txt" && ok "G0 surch_env_complete : RUST_LOG exigé dans chaque conteneur" || fail "RUST_LOG non exigé : $(cat "$OUT/required.txt")"
jq -e '.applied_to_every_surch_container.RUST_LOG == "warn,surch_api=info" and (.memory_source | test("pgmajfault"))' "$OUT/surch-env.json" > /dev/null 2>&1 \
  && ok "surch-env.json : RUST_LOG appliqué, mémoire lue dans memory.stat (anon, file, pgmajfault)" || fail "surch-env.json (RUST_LOG) : $(jq -c '{a:.applied_to_every_surch_container.RUST_LOG, m:.memory_source}' "$OUT/surch-env.json" 2>/dev/null)"
jq -e '.applied_to_every_surch_container.SURCH_IDMAP_DISK == "1" and .from_manifest == ["SURCH_IDMAP_DISK","SURCH_POSTINGS_DISK","RUST_LOG"]
       and (.index_state_per_leg | length) == 1 and .manifest_env_status == "confirmed"
       and (.unset_required | index("SURCH_SOURCE_FETCH_PROFILE*")) != null' "$OUT/surch-env.json" > /dev/null 2>&1 \
  && ok "surch-env.json : env appliqué, source manifeste, état d'index par jambe" || fail "surch-env.json : $(jq -c . "$OUT/surch-env.json" 2>/dev/null | cut -c1-300)"
jq -n '{surch:{env:{status:"confirmed", values:{SURCH_SOURCE_FETCH_PROFILE:"1"}}}}' > "$IN/manifest.json"
lib 'echo atteint > "$OUT/atteint"' > /dev/null 2> "$W/c5b.err"
[ ! -f "$OUT/atteint" ] && grep -q 'SURCH_SOURCE_FETCH_PROFILE' "$W/c5b.err" \
  && ok "manifeste avec SURCH_SOURCE_FETCH_PROFILE : refus avant toute mesure" || fail "bascule du manifeste acceptée"
jq -n '{surch:{env:{status:"confirmed", values:{SURCH_IDMAP_DISK:"1"}}}}' > "$IN/manifest.json"
LIB_ENV="SURCH_SOURCE_FETCH_PROFILE=1 SURCH_FUZZY_UNION_X=0" lib '
  printf "%s|%s\n" "${SURCH_SOURCE_FETCH_PROFILE:-}" "${SURCH_FUZZY_UNION_X:-}" > "$OUT/toggles.txt"
  printf "%s\n" "$SURCH_TOGGLES_STRIPPED" > "$OUT/stripped.txt"
' 2> /dev/null
[ "$(cat "$OUT/toggles.txt" 2>/dev/null)" = "|" ] && grep -q 'SURCH_SOURCE_FETCH_PROFILE' "$OUT/stripped.txt" \
  && ok "SURCH_SOURCE_FETCH_PROFILE* retirée de l'env du runner (les deux moteurs tournent sans)" || fail "bascules non retirées : $(cat "$OUT/toggles.txt" 2>/dev/null)"
grep -q 'proxy="engine-bench-ext-$side-proxy"' "$C/run-b.sh" && ok "isolation d'alias : nom de proxy de compose.ext.yml (bibliothèque partagée)" || fail "nom de proxy"

# ---- 6. démarrage à froid --------------------------------------------------
log "cas 6 : démarrage à froid (arrêt de tous les moteurs, vidage, conteneur neuf)"
lib '
  echo true > "$W/state/bench-surch"; echo true > "$W/state/bench-surch-restored"
  c_cold_start es 2048 squeeze-es-2048
  printf "%s|%s|%s\n" "$C_READY" "$C_DROP" "$C_RUNNING_AT_DROP" > "$OUT/cold.txt"
' 2> "$W/c6.err"
grep -nE '^stop -t 60 bench-surch$|^stop -t 60 bench-surch-restored$|^drop_caches|^run -d --name bench-es' "$W/docker.log" > "$W/c6.order"
l_stop=$(grep -n '^stop -t 60 bench-surch-restored$' "$W/docker.log" | cut -d: -f1)
l_drop=$(grep -n '^drop_caches' "$W/docker.log" | cut -d: -f1)
l_run=$(grep -n '^run -d --name bench-es' "$W/docker.log" | cut -d: -f1)
[ -n "$l_stop" ] && [ -n "$l_drop" ] && [ -n "$l_run" ] && [ "$l_stop" -lt "$l_drop" ] && [ "$l_drop" -lt "$l_run" ] \
  && ok "ordre : moteurs arrêtés → drop_caches → docker run ES neuf" || fail "ordre : $(tr '\n' ' ' < "$W/c6.order")"
grep -q -- '--memory 2048m --memory-swap 2048m' "$W/docker.log" && grep -q 'ES_JAVA_OPTS=-Xms1024m -Xmx1024m' "$W/docker.log" \
  && ok "conteneur neuf au cap du palier, tas ES = cap/2" || fail "cap/tas : $(grep 'run -d' "$W/docker.log")"
[ "$(cat "$OUT/cold.txt")" = "0|true|" ] && ok "prêt, vidage appliqué, aucun moteur en marche au vidage" || fail "démarrage à froid : $(cat "$OUT/cold.txt")"
lib 'C_DROP=true C_RUNNING_AT_DROP= C_READY=0 c_cache_json "{\"file\":100}" "{\"file\":900}" > "$OUT/cache.json"'
jq -e '.charged == true and .file_growth_bytes == 800 and .stop_before_drop and .fresh_container' "$OUT/cache.json" > /dev/null 2>&1 \
  && ok "preuve : cache de pages compté au cgroup neuf (file +800)" || fail "preuve de cache : $(cat "$OUT/cache.json")"

# ---- 7. jambe de charge par rounds -----------------------------------------
log "cas 7 : jambe de charge, un round par invocation"
printf 'ok\nok\ntimeout\n' > "$W/tsx-plan"
lib 'DRIVER=x LOAD=y; c_load_leg es http://127.0.0.1:1 deces "$OUT/load-es.json" 3 es-load; echo "$C_LEG_STATUS" > "$OUT/st.txt"' 2> "$W/c7a.err"
[ "$(cat "$OUT/st.txt")" = slow ] && ok "round 3 hors délai : jambe « slow », jamais « fail »" || fail "statut : $(cat "$OUT/st.txt")"
jq -e '.rounds == 2 and .search.all.p95_ms == 15 and .merge.status == "slow" and .merge.rounds_planned == 3' "$OUT/load-es.json" > /dev/null 2>&1 \
  && ok "load-es.json : 2 rounds finis gardés (médiane p95 15 ms)" || fail "fusion : $(jq -c '{rounds, p95:.search.all.p95_ms, merge:.merge.status}' "$OUT/load-es.json" 2>/dev/null)"
jq -e '.rounds_completed == 2 and (.rounds | length) == 3 and .rounds[2].complete == false and .rounds[2].rc == 124' "$OUT/load-es-rounds.json" > /dev/null 2>&1 \
  && ok "load-es-rounds.json : 3 rounds journalisés, le 3e incomplet (rc 124)" || fail "résumé : $(jq -c . "$OUT/load-es-rounds.json" 2>/dev/null | cut -c1-200)"
grep -c -- '--rounds 1' "$W/tsx.log" | grep -qx 3 && ok "pilote gelé appelé avec --rounds 1 à chaque round" || fail "invocations : $(wc -l < "$W/tsx.log")"
printf 'err\nok\nok\n' > "$W/tsx-plan"
lib 'DRIVER=x LOAD=y; c_load_leg es http://127.0.0.1:1 deces "$OUT/load-es.json" 3 es-load; echo "$C_LEG_STATUS" > "$OUT/st.txt"' 2> /dev/null
[ "$(cat "$OUT/st.txt")" = fail ] && jq -e '.search.all.errors == 3 and .rounds == 3' "$OUT/load-es.json" > /dev/null 2>&1 \
  && ok "erreurs au round 1 : jambe « fail », rounds suivants mesurés" || fail "erreurs : $(cat "$OUT/st.txt")"
printf 'ok\n' > "$W/tsx-plan"
lib 'DRIVER=x LOAD=y; RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + 60 )); c_load_leg es http://127.0.0.1:1 deces "$OUT/load-es.json" 3 es-load; echo "$C_LEG_STATUS" > "$OUT/st.txt"' 2> /dev/null
[ "$(cat "$OUT/st.txt")" = deadline ] && [ ! -f "$OUT/load-es.json" ] && jq -e '.merged_report == null' "$OUT/load-es-rounds.json" > /dev/null 2>&1 \
  && ok "échéance du run : « deadline », aucun rapport inventé, résumé écrit" || fail "échéance : $(cat "$OUT/st.txt")"

# ---- 8. échelles ------------------------------------------------------------
log "cas 8 : échelles (dichotomie ES, descente surch, échéance, jambe non servie)"
# Palier simulé : pass si cap ≥ SEUIL, sinon fail ; preuve de cache complète.
STUB='c_squeeze_step() {
  local s=fail; [ "$2" -ge "$SEUIL" ] && s=pass
  jq -nc --argjson cap "$2" --arg s "$s" "{cap_mib:\$cap, status:\$s, from:\"squeeze\", load:\"full\", cache:{drop_applied:true, engines_running_at_drop:[], charged:true}}" >> "$OUT/squeeze-$1.jsonl"
  C_STEP_STATUS=$s
}
C_LEG_STATUS_es=pass C_ROUND_S_es=600 C_LEG_CACHE_es="{\"drop_applied\":true,\"engines_running_at_drop\":[],\"charged\":true}"
C_LEG_STATUS_surch=pass C_ROUND_S_surch=500 C_LEG_CACHE_surch="{\"drop_applied\":true,\"engines_running_at_drop\":[],\"charged\":true}"'
lib "$STUB"'
  SEUIL=2048 c_ladder es "4096 3584 3072 2560 2048 1536 1024 512" 0 bisect
' 2> "$W/c8a.err"
jq -e '.order_tested_mib == [2560,1536,2048] and .floor_mib == 2048 and .stopped_by == "fail" and .mode == "bisect"
       and .protocol_id == "c-cache-charged-v1" and .cache_protocol.drop_applied_all == true and .steps[0].from == "load-leg"' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "dichotomie ES : 3 paliers (2560, 1536, 2048), plancher 2048, arrêt fail" || fail "dichotomie : $(jq -c '{order_tested_mib, floor_mib, stopped_by}' "$OUT/squeeze-es.json" 2>/dev/null)"
cp "$OUT/squeeze-es.json" "$W/squeeze-es-bisect.json"
node --input-type=module -e "
  import { normaliserEtouffement, plancherEncadre } from '$C/verdict.mjs';
  import { readFileSync } from 'node:fs';
  const criteres = JSON.parse(readFileSync('$C/criteres.json', 'utf8'));
  const grille = criteres.p3.grilles_par_vm?.c?.es;
  const r = plancherEncadre(normaliserEtouffement(JSON.parse(readFileSync('$W/squeeze-es-bisect.json', 'utf8'))), criteres, grille);
  process.exit(r.ok && Array.isArray(grille) ? 0 : 1);
" 2> "$W/c8-verdict.err" && ok "verdict.mjs : plancher ES de la dichotomie encadré sur la grille ES de la VM C" || fail "verdict : plancher dichotomique non encadré ($(head -2 "$W/c8-verdict.err"))"
lib "$STUB"'
  SEUIL=9999 c_ladder es "4096 3584 3072 2560 2048 1536 1024 512" 0 bisect
' 2> /dev/null
jq -e '.order_tested_mib == [2560,3584,4096] and .floor_mib == 4608 and .stopped_by == "fail"' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "dichotomie ES : échec dès 4096 → plancher au cap de service 4608 (jambe)" || fail "dichotomie haute : $(jq -c '{order_tested_mib, floor_mib, stopped_by}' "$OUT/squeeze-es.json" 2>/dev/null)"
lib "$STUB"'
  SEUIL=0 c_ladder es "4096 3584 3072 2560 2048 1536 1024 512" 0 bisect
' 2> /dev/null
jq -e '.floor_mib == 512 and .stopped_by == "grid_end" and (.order_tested_mib | length) == 4' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "dichotomie ES : tout passe → bas de grille 512 en 4 paliers, grid_end" || fail "bas de grille : $(jq -c '{order_tested_mib, floor_mib, stopped_by}' "$OUT/squeeze-es.json" 2>/dev/null)"
lib "$STUB"'
  SEUIL=2560 c_ladder surch "3072 2560 2048 1536" 0 sequential
' 2> /dev/null
jq -e '.order_tested_mib == [3072,2560,2048] and .floor_mib == 2560 and .stopped_by == "fail" and .mode == "sequential"' "$OUT/squeeze-surch.json" > /dev/null 2>&1 \
  && ok "descente surch : 3072, 2560, 2048 (fail) → plancher 2560" || fail "descente : $(jq -c '{order_tested_mib, floor_mib, stopped_by}' "$OUT/squeeze-surch.json" 2>/dev/null)"
lib "$STUB"'
  SEUIL=0 c_ladder surch "3072 2560 2048 1536" 0 bottom-first
' 2> /dev/null
jq -e '.order_tested_mib == [1536] and .floor_mib == 1536 and .stopped_by == "grid_end" and .mode == "bottom-first"' "$OUT/squeeze-surch.json" > /dev/null 2>&1 \
  && ok "surch bas de grille d'abord : 1536 passe → plancher 1536 en UN palier (grid_end)" || fail "bottom-first : $(jq -c '{order_tested_mib, floor_mib, stopped_by}' "$OUT/squeeze-surch.json" 2>/dev/null)"
cp "$OUT/squeeze-surch.json" "$W/squeeze-surch-bas.json"
node --input-type=module -e "
  import { normaliserEtouffement, plancherEncadre } from '$C/verdict.mjs';
  import { readFileSync } from 'node:fs';
  const criteres = JSON.parse(readFileSync('$C/criteres.json', 'utf8'));
  const r = plancherEncadre(normaliserEtouffement(JSON.parse(readFileSync('$W/squeeze-surch-bas.json', 'utf8'))), criteres, criteres.p3.grilles_par_vm.c.surch);
  process.exit(r.ok ? 0 : 1);
" 2> /dev/null && ok "verdict.mjs : plancher surch au bas de la grille C reconnu (encadré par grid_end)" || fail "verdict : plancher surch bas de grille refusé"
lib "$STUB"'
  SEUIL=2560 c_ladder surch "3072 2560 2048 1536" 0 bottom-first
' 2> /dev/null
jq -e '.order_tested_mib == [1536,2560,2048] and .floor_mib == 2560 and .stopped_by == "fail"' "$OUT/squeeze-surch.json" > /dev/null 2>&1 \
  && ok "surch bas de grille en échec → dichotomie au-dessus : 1536, 2560, 2048 → plancher 2560" || fail "bottom-first échec : $(jq -c '{order_tested_mib, floor_mib, stopped_by}' "$OUT/squeeze-surch.json" 2>/dev/null)"
lib "$STUB"'
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + 300 ))
  SEUIL=0 c_ladder es "4096 2048" 0 bisect
' 2> /dev/null
jq -e '.stopped_by == "deadline" and (.order_tested_mib | length) == 0 and .floor_mib == 4608' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "échéance trop proche : aucun palier, arrêt « deadline » (majorant seul)" || fail "échéance : $(jq -c '{order_tested_mib, floor_mib, stopped_by}' "$OUT/squeeze-es.json" 2>/dev/null)"
lib "$STUB"'
  C_LEG_STATUS_es=slow
  SEUIL=0 c_ladder es "4096 2048" 0 bisect
' 2> /dev/null
jq -e '.stopped_by == "serve_cap_slow" and .floor_mib == null and .steps[0].status == "slow"' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "jambe ES « slow » au cap de service : pas de descente, aucun plancher" || fail "jambe non servie : $(jq -c '{floor_mib, stopped_by}' "$OUT/squeeze-es.json" 2>/dev/null)"

# ---- 9. palier réel (faux docker/curl/tsx) ---------------------------------
log "cas 9 : palier complet (statut, cache, délai plafonné par l'échéance)"
printf 'ok\n' > "$W/tsx-plan"
lib 'DRIVER=x LOAD=y; c_squeeze_step es 3072 900 0; echo "$C_STEP_STATUS" > "$OUT/st.txt"' 2> "$W/c9a.err"
[ "$(cat "$OUT/st.txt")" = pass ] && jq -e '.cap_mib == 3072 and .heap_mib == 1536 and .status == "pass" and .load == "full"
  and .cache.drop_applied == true and .cache.charged == true and .cache.engines_running_at_drop == [] and .count == 10' "$OUT/squeeze-es.jsonl" > /dev/null 2>&1 \
  && ok "palier 3072 : pass, charge complète, cache vidé puis compté (file 100 → 200), _count relu" || fail "palier : $(cat "$OUT/squeeze-es.jsonl" 2>/dev/null | cut -c1-300)"
grep -q -- '--rounds 1' "$W/tsx.log" && grep -q -- '--replay y' "$W/tsx.log" && ok "palier : corpus de charge complet, un round" || fail "palier : $(cat "$W/tsx.log")"
printf 'timeout\n' > "$W/tsx-plan"
lib 'DRIVER=x LOAD=y; c_squeeze_step es 2048 300 1; echo "$C_STEP_STATUS" > "$OUT/st.txt"' 2> /dev/null
[ "$(cat "$OUT/st.txt")" = deadline ] && ok "délai raccourci par l'échéance puis dépassé : « deadline », pas « slow »" || fail "délai plafonné : $(cat "$OUT/st.txt")"
printf 'timeout\n' > "$W/tsx-plan"
lib 'DRIVER=x LOAD=y; c_squeeze_step es 2048 300 0; echo "$C_STEP_STATUS" > "$OUT/st.txt"' 2> /dev/null
[ "$(cat "$OUT/st.txt")" = slow ] && ok "délai normal dépassé : « slow »" || fail "délai : $(cat "$OUT/st.txt")"
FAKE_COUNT=7 lib 'DRIVER=x LOAD=y; c_squeeze_step surch 2048 300 0; echo "$C_STEP_STATUS" > "$OUT/st.txt"' 2> /dev/null
[ "$(cat "$OUT/st.txt")" = invalid ] && ok "_count faux après redémarrage : palier « invalid »" || fail "_count : $(cat "$OUT/st.txt")"

# ---- 10. budget ------------------------------------------------------------
log "cas 10 : budget (RUN_MAX_S de la couche 3 moins la marge de boot)"
lib 'echo $(( RUN_DEADLINE_EPOCH - $(date -u +%s) )) > "$OUT/left.txt"; echo "$T_LOAD $RUN_MAX_S $C_BOOT_MARGIN_S" > "$OUT/b.txt"' 2> /dev/null
left=$(cat "$OUT/left.txt" 2>/dev/null || echo 0)
[ "$left" -ge 17690 ] && [ "$left" -le 17700 ] && [ "$(cat "$OUT/b.txt")" = "5400 18900 1200" ] \
  && ok "échéance runner = 18900 − 1200 s, plafond de jambe 5400 s" || fail "budget : $left / $(cat "$OUT/b.txt" 2>/dev/null)"

# ---- 11. vidage simulé (répétition sans root) ------------------------------
log "cas 11 : DROP_CACHES_DRY=1 (chemin du vidage exercé sans /proc, inscrit simulé)"
DROP_REEL='eval "$(sed -n "/^drop_caches() {/,/^}/p" "$C/run-b.sh")"'
LIB_ENV="DROP_CACHES_DRY=1" lib "$DROP_REEL"'
  LOCAL=1
  drop_caches palier-test
  printf "%s|%s\n" "$DROP_APPLIED" "$DROP_SIMULATED" > "$OUT/drop.txt"
  c_cold_start es 2048 squeeze-es-2048
  C_READY=0 c_cache_json "{\"file\":100}" "{\"file\":900}" > "$OUT/cache-sim.json"
' 2> "$W/c11a.err"
[ "$(cat "$OUT/drop.txt" 2>/dev/null)" = "true|true" ] && [ "$(cat "$RUN/drop_caches.dry" 2>/dev/null)" = 3 ] \
  && ok "DROP_CACHES_DRY=1 : sync + écriture de 3 dans \$RUN/drop_caches.dry, même en --local" || fail "vidage simulé : $(cat "$OUT/drop.txt" 2>/dev/null), $(head -2 "$W/c11a.err")"
jq -se 'length == 2 and all(.[]; .applied == true and .simulated == true)' "$OUT/cache-vidages.txt" > /dev/null 2>&1 \
  && ok "cache-vidages.txt : chaque vidage simulé inscrit « simulated: true »" || fail "cache-vidages : $(cat "$OUT/cache-vidages.txt" 2>/dev/null)"
jq -e '.drop_applied == true and .drop_simulated == true' "$OUT/cache-sim.json" > /dev/null 2>&1 \
  && ok "preuve de palier : drop_simulated porté par le démarrage à froid" || fail "preuve simulée : $(cat "$OUT/cache-sim.json" 2>/dev/null)"
grep -q 'drop_caches SIMULÉ' "$W/c11a.err" && ok "journal : vidage dit SIMULÉ" || fail "journal du vidage simulé"
rm -f "$RUN/drop_caches.dry"
lib "$DROP_REEL"'
  LOCAL=1
  drop_caches palier-test
  printf "%s|%s\n" "$DROP_APPLIED" "$DROP_SIMULATED" > "$OUT/drop.txt"
' 2> /dev/null
[ "$(cat "$OUT/drop.txt" 2>/dev/null)" = "false|false" ] && [ ! -e "$RUN/drop_caches.dry" ] && grep -q '"applied":false' "$OUT/cache-vidages.txt" \
  && ok "sans DROP_CACHES_DRY ni root : vidage sauté et dit (applied false)" || fail "vidage sans root : $(cat "$OUT/drop.txt" 2>/dev/null)"
STUB_SIM='c_squeeze_step() {
  jq -nc --argjson cap "$2" "{cap_mib:\$cap, status:\"pass\", from:\"squeeze\", load:\"full\", cache:{drop_applied:true, drop_simulated:true, engines_running_at_drop:[], charged:true}}" >> "$OUT/squeeze-$1.jsonl"
  C_STEP_STATUS=pass
}
C_LEG_STATUS_es=pass C_ROUND_S_es=600 C_LEG_CACHE_es="{\"drop_applied\":true,\"drop_simulated\":true,\"engines_running_at_drop\":[],\"charged\":true}"'
lib "$STUB_SIM"'
  c_ladder es "4096 2048" 0 bisect
' 2> /dev/null
jq -e '.cache_protocol.drop_applied_all == false and .cache_protocol.steps_drop_simulated == 3 and .cache_protocol.steps_drop_applied == 3' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "échelle sur vidages simulés : drop_applied_all faux, steps_drop_simulated compté (verdict refuse le plancher)" || fail "protocole simulé : $(jq -c '.cache_protocol' "$OUT/squeeze-es.json" 2>/dev/null)"

# ---- 12. jq 1.7 : scripts d'engine-bench et builtins jq 1.8 -----------------
log "cas 12 : scanner jq 1.7 sur engine-bench/*.sh, builtins jq 1.8 seuls"
mapfile -t eb_scripts < <(ls "$C"/../*.sh 2>/dev/null)
if [ "${#eb_scripts[@]}" -gt 0 ] && node "$W/jq17.mjs" "${eb_scripts[@]}" > "$W/jq17-eb.out" 2>&1; then
  ok "aucune valeur d'objet jq 1.8 seule dans engine-bench/*.sh (${#eb_scripts[@]} scripts : stack.sh…)"
else
  fail "formes jq 1.8 dans engine-bench/*.sh : $(head -3 "$W/jq17-eb.out" 2>/dev/null | tr '\n' ' ')"
fi
# Builtins apparus en jq 1.8 (absents du jq 1.7.1 d'Ubuntu 24.04) : abs, toarray,
# trimstr, have_decnum, add/1, @urid. Recherche dans les programmes jq des scripts.
mapfile -t all_scripts < <(ls "$C"/*.sh "$C"/../*.sh | grep -v '[.]test[.]sh$')
if grep -nE "jq .*('|\| *)(abs|toarray|trimstr\(|have_decnum|add\(|@urid)" "${all_scripts[@]}" > "$W/jq18-builtins.out" 2>&1; then
  fail "builtin jq 1.8 seul : $(head -2 "$W/jq18-builtins.out" | tr '\n' ' ')"
else
  ok "aucun builtin jq 1.8 seul (abs, toarray, trimstr, have_decnum, add/1, @urid) dans ${#all_scripts[@]} scripts"
fi

# ---- 13. ligne « index reopened » (bundle 19, image M3) ----------------------
log "cas 13 : ligne de réouverture relevée par conteneur, signalée sans arrêt"
lib '
  printf "\033[2m2026-12-09T01:00:00Z\033[0m \033[32m INFO\033[0m \033[2msurch_api\033[0m\033[2m:\033[0m index reopened \033[3mdir\033[0m\033[2m=\033[0m/data/indices/deces \033[3mprefix_postings_on_disk\033[0m\033[2m=\033[0mtrue \033[3mid_maps_on_disk\033[0m\033[2m=\033[0mtrue\n" > "$W/state/bench-surch.logs"
  c_reopen_check surch-load bench-surch
  printf "WARN autre ligne\n INFO surch_api: index reopened dir=/data/indices/deces prefix_postings_on_disk=false id_maps_on_disk=true\n" > "$W/state/bench-surch-restored.logs"
  c_reopen_check surch-restored bench-surch-restored
  c_reopen_check squeeze-surch-1536 bench-sans-journal
  SURCH_MANIFEST_ENV=(SURCH_IDMAP_DISK=1 RUST_LOG=warn,surch_api=info)
  c_write_reopen_report
  echo atteint > "$OUT/atteint"
' 2> "$W/c13.err"
[ -f "$OUT/atteint" ] && ok "réouverture absente ou fausse : la course continue (fail-soft)" || fail "c_reopen_check a arrêté la course ($(tail -2 "$W/c13.err"))"
jq -e '.status == "flagged" and .legs_checked == 3 and .legs_ok == 1 and .flagged_legs == ["surch-restored","squeeze-surch-1536"]
       and .legs[0].status == "ok" and .legs[0].last.prefix_postings_on_disk == true and .legs[0].last.id_maps_on_disk == true
       and .legs[1].status == "mismatch" and .legs[1].last.prefix_postings_on_disk == false and .legs[2].status == "absent"
       and .rust_log == "warn,surch_api=info"' "$OUT/surch-index-reopen.json" > /dev/null 2>&1 \
  && ok "surch-index-reopen.json : ok (codes ANSI retirés), mismatch (false), absent ; statut flagged" || fail "réouverture : $(jq -c '{status, legs_ok, flagged_legs, l:[.legs[] | {leg, status, last}]}' "$OUT/surch-index-reopen.json" 2>/dev/null | cut -c1-300)"
grep -qx 'WARN autre ligne' "$OUT/surch-logs/surch-restored.reopen.txt" && fail "journal : une ligne hors réouverture archivée" || ok "journal : seules les lignes « index reopened » sont gardées"
grep -q 'ATTENTION réouverture surch-restored' "$W/c13.err" && ok "journal du runner : écart dit (ATTENTION)" || fail "écart de réouverture non journalisé"
cp "$OUT/surch-index-reopen.json" "$W/reopen-flagged.json"
node --input-type=module -e "
  import { controlesGardesRunC } from '$C/verdict.mjs';
  import { readFileSync } from 'node:fs';
  const [c] = controlesGardesRunC({ rapports: { 'surch-index-reopen.json': JSON.parse(readFileSync('$W/reopen-flagged.json', 'utf8')) } });
  process.exit(c.nom === 'surch_index_reopen' && c.statut === 'RAPPORTE' && c.avertissement === true ? 0 : 1);
" && ok "verdict.mjs : réouverture signalée = avertissement G0 rapporté (non décisif)" || fail "verdict : réouverture signalée mal lue"

# ---- 14. lecture seule après restauration (bundle 19) -------------------------
log "cas 14 : snapshot refusé après restauration, empreinte du volume, relevé du proxy"
lib '
  lib_snapshot_surch() { echo "snapshot-lib" >> "$W/docker.log"; }
  lib_restore_surch() { echo "restore-lib" >> "$W/docker.log"; }
  printf "{\"phase\":\"surch-service\"}\n{\"phase\":\"surch-snapshot\"}\n{\"phase\":\"surch-restore\"}\n{\"phase\":\"surch-restored-load\"}\n" > "$OUT/phases.ndjson"
  snapshot_surch
  restore_surch
  snapshot_surch
  printf "100|2026-12-09 01:00:00.100000000 +0000|11|/data/indices/deces/seg-1\n" > "$W/state/fp-bench-surch-restored-data"
  c_fp_begin surch-restored-load bench-surch-restored-data
  printf "120|2026-12-09 01:05:00.200000000 +0000|12|/data/indices/deces/seg-1\n" > "$W/state/fp-bench-surch-restored-data"
  c_fp_end surch-restored-load bench-surch-restored-data
  c_fp_begin restored-parity bench-surch-restored-data
  c_fp_end restored-parity bench-surch-restored-data
  c_fp_begin squeeze-surch-1536 volume-illisible
  c_fp_end squeeze-surch-1536 volume-illisible
  jq -n "{schema:\"bench.engine-proxy.v1\", totals:{exchanges:4}, dropped:0,
          byPath:[{method:\"POST\", path:\"/deces/_search\", n:3}, {method:\"POST\", path:\"/deces/_refresh\", n:1}],
          prefixes:{DATE_NAISSANCE:{\"4\":3}, DATE_DECES:{\"7\":1}}}" > "$W/state/proxy-engine-bench-ext-surch-proxy.json"
  run_c_proxy_hook restored-parity surch
  c_write_readonly_report
  c_write_observed_prefixes
  echo atteint > "$OUT/atteint"
' 2> "$W/c14.err"
[ -f "$OUT/atteint" ] && ok "écarts de lecture seule : la course continue (fail-soft)" || fail "lecture seule : arrêt ($(tail -2 "$W/c14.err"))"
[ "$(grep -c '^snapshot-lib$' "$W/docker.log")" = 1 ] && grep -q '^restore-lib$' "$W/docker.log" \
  && ok "snapshot avant restauration exécuté, snapshot APRÈS restauration refusé" || fail "ordre snapshot/restauration : $(grep -E 'lib$' "$W/docker.log" | tr '\n' ' ')"
grep -q -- '-v bench-surch-restored-data:/data:ro' "$W/docker.log" && grep -q -- '--network none' "$W/docker.log" && grep -q 'find /data -type f -exec stat' "$W/docker.log" \
  && ok "empreinte : volume monté en lecture seule, réseau coupé, image utilitaire" || fail "empreinte : $(grep 'find /data' "$W/docker.log" | head -1)"
jq -e '.status == "flagged" and .snapshot_refused_after_restore == 1 and .order.snapshot_before_restore == true and .order.snapshot_after_restore == false
       and ([.volume_legs[] | {leg, status}] == [{leg:"surch-restored-load", status:"changed"}, {leg:"restored-parity", status:"ok"}, {leg:"squeeze-surch-1536", status:"unreadable"}])
       and .restored_parity_proxy.non_read == [{method:"POST", path:"/deces/_refresh", n:1}]
       and (.flagged | map(select(test("_refresh"))) | length) == 1
       and (.flagged | map(select(test("snapshot requested after"))) | length) == 1' "$OUT/surch-readonly.json" > /dev/null 2>&1 \
  && ok "surch-readonly.json : volume changé, illisible, snapshot refusé, _refresh vu au proxy → flagged" || fail "lecture seule : $(jq -c '{status, flagged, order}' "$OUT/surch-readonly.json" 2>/dev/null | cut -c1-400)"
[ -s "$OUT/surch-volume-fp/surch-restored-load.diff.txt" ] && [ ! -f "$OUT/surch-volume-fp/restored-parity.after.txt" ] \
  && ok "empreinte : écart gardé (diff), liste identique non dupliquée" || fail "empreinte : fichiers $(ls "$OUT/surch-volume-fp" 2>/dev/null | tr '\n' ' ')"
jq -e '.status == "flagged" and .out_of_bounds == [{source:"restored-parity-surch", field:"DATE_DECES", length:7, n:1}]' "$OUT/corpus-guard-observed.json" > /dev/null 2>&1 \
  && ok "corpus-guard-observed.json : préfixe DATE_DECES de 7 vu au proxy → flagged" || fail "préfixes vus : $(jq -c . "$OUT/corpus-guard-observed.json" 2>/dev/null | cut -c1-300)"
lib '
  printf "{\"phase\":\"surch-snapshot\"}\n{\"phase\":\"surch-restore\"}\n" > "$OUT/phases.ndjson"
  printf "100|t|11|/data/indices/deces/seg-1\n" > "$W/state/fp-bench-surch-restored-data"
  c_fp_begin restored-parity bench-surch-restored-data
  c_fp_end restored-parity bench-surch-restored-data
  jq -n "{schema:\"bench.engine-proxy.v1\", totals:{exchanges:2}, byPath:[{method:\"POST\", path:\"/deces/_search?scroll=1m\", n:1}, {method:\"DELETE\", path:\"/_search/scroll\", n:1}], prefixes:{DATE_NAISSANCE:{\"4\":1}}}" > "$W/state/proxy-engine-bench-ext-surch-proxy.json"
  run_c_proxy_hook restored-parity surch
  c_write_readonly_report
  c_write_observed_prefixes
' 2> /dev/null
jq -e '.status == "ok" and .flagged == [] and .restored_parity_proxy.non_read == []' "$OUT/surch-readonly.json" > /dev/null 2>&1 \
  && jq -e '.status == "ok"' "$OUT/corpus-guard-observed.json" > /dev/null 2>&1 \
  && ok "cas sain : scroll et clear-scroll sont des lectures, volume inchangé → ok" || fail "cas sain : $(jq -c '{status, flagged}' "$OUT/surch-readonly.json" 2>/dev/null)"

# ---- 15. garde des corpus avant la course (bundle 19) -------------------------
log "cas 15 : corpus rejoués (préfixes de date 4 à 6, lecture seule) gardés avant toute mesure"
jq -n '{requests:[{name:"a", request:{method:"POST", path:"/deces/_search", body:{query:{prefix:{DATE_NAISSANCE:{value:"1936"}}}}}}]}' > "$W/load-bon.json"
jq -n '{requests:[{name:"b", request:{method:"POST", path:"/deces/_search", body:{query:{prefix:{DATE_DECES:"2024011"}}}}}]}' > "$W/load-sept.json"
lib 'LOAD="$W/load-bon.json"; REPLAY_FIXTURE="$W/load-bon.json"; MAPPING="$W/absent.json"; c_corpus_guard; echo atteint > "$OUT/atteint"' 2> "$W/c15a.err"
[ -f "$OUT/atteint" ] && jq -e '.ok == true and .parity_cases.ok == true and (.es_corpora | length) == 2' "$OUT/corpus-guard.json" > /dev/null 2>&1 \
  && ok "corpus conformes (et cas de parité réels de cas.mjs) : la course part, corpus-guard.json ok" || fail "garde conforme : $(tail -2 "$W/c15a.err")"
lib 'LOAD="$W/load-sept.json"; REPLAY_FIXTURE="$W/load-bon.json"; MAPPING="$W/absent.json"; c_corpus_guard; echo atteint > "$OUT/atteint"' > /dev/null 2> "$W/c15b.err"
[ ! -f "$OUT/atteint" ] && grep -q 'préfixe de date hors bornes' "$W/c15b.err" && jq -e '.es_corpora[0].three_or_seven_count == 1' "$OUT/corpus-guard.json" > /dev/null 2>&1 \
  && ok "préfixe DATE_DECES de 7 caractères : arrêt avant toute mesure" || fail "garde : préfixe de 7 accepté ($(tail -2 "$W/c15b.err"))"
grep -q 'DRY garde des corpus' "$W/dry.err" && ok "--dry-run : garde des corpus annoncée" || fail "--dry-run : garde des corpus absente du plan"

# ---- 16. paliers surch : empreinte et réouverture ; pgmajfault ---------------
log "cas 16 : palier surch (empreinte du volume, réouverture), pgmajfault des preuves de cache"
printf 'ok\n' > "$W/tsx-plan"
lib '
  DRIVER=x LOAD=y
  printf "INFO surch_api: index reopened dir=/data/indices/deces prefix_postings_on_disk=true id_maps_on_disk=true\n" > "$W/state/bench-surch.logs"
  printf "1|t|1|/data/indices/deces/manifest\n" > "$W/state/fp-bench-surch-data"
  c_squeeze_step surch 2048 300 0
  echo "$C_STEP_STATUS" > "$OUT/st.txt"
' 2> "$W/c16.err"
[ "$(cat "$OUT/st.txt" 2>/dev/null)" = pass ] && jq -se 'length == 1 and .[0].leg == "squeeze-surch-2048" and .[0].status == "ok"' "$OUT/surch-readonly.jsonl" > /dev/null 2>&1 \
  && jq -se '.[0].leg == "squeeze-surch-2048" and .[0].status == "ok"' "$OUT/surch-index-reopen.jsonl" > /dev/null 2>&1 \
  && ok "palier surch : volume inchangé par la charge, ligne de réouverture relevée" || fail "palier surch : $(cat "$OUT/surch-readonly.jsonl" "$OUT/surch-index-reopen.jsonl" 2>/dev/null | cut -c1-200 | tr '\n' ' ')"
lib 'C_DROP=true C_RUNNING_AT_DROP= C_READY=0 c_cache_json "{\"file\":100,\"pgmajfault\":40}" "{\"file\":900,\"pgmajfault\":75}" > "$OUT/cache.json"'
jq -e '.pgmajfault_delta == 35 and .cgroup_after_load.pgmajfault == 75' "$OUT/cache.json" > /dev/null 2>&1 \
  && ok "preuve de cache : pgmajfault avant/après et delta (35)" || fail "pgmajfault : $(cat "$OUT/cache.json")"
grep -q 'pgmajfault|workingset_refault_file' "$C/run-c.sh" && ok "cgroup_mem lit pgmajfault dans memory.stat" || fail "cgroup_mem sans pgmajfault"

if [ "$RC" = 0 ]; then log "recette : tout vert"; else log "recette : ÉCHEC"; fi
exit "$RC"
