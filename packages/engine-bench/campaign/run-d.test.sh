#!/usr/bin/env bash
# run-d.test.sh — recette de run-d.sh (VM D) sans conteneur, sans VM, sans S3.
# Référence : tmp/studies/es-to-rust/campaign-v1/run-d-readme.md.
#
# Ce que la recette prouve :
#   1. lecture, aide, arguments refusés (sortie 2) ;
#   2. `--dry-run` : ordre de la VM D (sonde S3, restauration, ingestion ES,
#      échelles AVANT la parité, requêtes réelles en dernier), plan ;
#   3. contrat de preuve (expected-files-d.txt) ;
#   4. échelles à référence : montée quand le cap de service est lent, descente
#      séquentielle (ES) ou bas de grille d'abord (surch), plancher ENCADRÉ lu
#      par verdict.mjs (grille d), échéance, aucune référence ;
#   5. palier réel (faux docker, curl, tsx) : statut, round, référence ;
#   6. snapshot de C : liste figée vérifiée, repli sur ingestion, snap-source.json ;
#   7. requêtes réelles : préparation (garde des préfixes), rejeu contre un faux
#      moteur, écarts, archive privée HORS des preuves, aucune valeur dans $OUT ;
#   8. analysis-c F1 : la parité restaurée passe les témoins.
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/.
set -uo pipefail

C=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$C/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$C/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-run-d}
IN=$W/in
RUN=$W/run
OUT=$W/out

log() { printf '[run-d.test] %s\n' "$*"; }
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
RC=0

rm -rf "${W:?}"
mkdir -p "$IN" "$RUN" "$OUT" "$W/bin" "$W/state"

d() {
  BENCH_IN="$IN" BENCH_OUT="$OUT" BENCH_RUN="$RUN" BENCH_PRIVATE="$W/private" timeout 120 bash "$C/run-d.sh" "$@"
}

# ---- 1. lecture, aide, arguments refusés -------------------------------------
log "cas 1 : bash -n, --help, arguments refusés"
bash -n "$C/run-d.sh" 2> "$W/syntax.log" && ok "bash -n" || fail "bash -n (voir $W/syntax.log)"
if d --help > "$W/help.txt" 2>&1; then ok "--help sort en 0"; else fail "--help ne sort pas en 0"; fi
for motif in 's3-probe' 'surch-restore' 'realq' 'snap/c-20261209T030836Z-c' '--ladder-es-up' '--ref-mib' 'BENCH_PRIVATE' 'F1' 'F3'; do
  grep -qF -- "$motif" "$W/help.txt" && ok "aide : $motif documenté" || fail "aide : $motif absent"
done
grep -qF 'set -Eeuo' "$W/help.txt" && fail "aide : fuite du corps du script" || ok "aide : bornée au commentaire d'en-tête"
d --pas-un-drapeau > /dev/null 2> "$W/bad.err"; rc=$?
[ "$rc" -eq 2 ] && grep -q 'usage :' "$W/bad.err" && ok "argument inconnu : sortie 2 et usage" || fail "argument inconnu : rc=$rc"
d --ladder-surch="1536 abc" > /dev/null 2>&1; rc=$?
[ "$rc" -eq 2 ] && ok "palier non entier refusé (sortie 2)" || fail "palier non entier : rc=$rc"
D_ES_DOWN_MODE=hasard d --dry-run > /dev/null 2>&1; rc=$?
[ "$rc" -eq 2 ] && ok "mode de descente inconnu : sortie 2" || fail "mode de descente : rc=$rc"

# ---- 2. plan à blanc ---------------------------------------------------------
log "cas 2 : --dry-run"
d --dry-run > "$W/dry.out" 2> "$W/dry.err"; rc=$?
[ "$rc" -eq 0 ] && ok "--dry-run sort en 0" || fail "--dry-run sort en $rc ($(tail -3 "$W/dry.err" | tr '\n' ' '))"
ordre=$(jq -r 'select(.phase != null) | .phase' "$OUT/dry-run.txt" 2>/dev/null | grep -vE '^(sampler-on|load-corpus|load-driver)$' | tr '\n' ' ')
attendu='s3-probe surch-restore ingest idle surch-load ref-surch-10240 squeeze-surch-3072 squeeze-surch-2048 squeeze-surch-1792 squeeze-surch-1536 es-load ref-es-10240 squeeze-es-6144 squeeze-es-8192 squeeze-es-4096 squeeze-es-3584 squeeze-es-3072 squeeze-es-2560 squeeze-es-2048 squeeze-es-1536 squeeze-es-1024 squeeze-es-512 parity restored-parity agg-sonde realq pack '
[ "$ordre" = "$attendu" ] && ok "ordre de la VM D (restauration, ES seul, échelles avant la parité, requêtes réelles en dernier)" || fail "ordre : $ordre"
jq -s -e 'map(select(.plan != null)) | length == 1 and (.[0].plan | .role == "d" and .reference_cap_mib == 10240 and .slow_factor_pct == 250
       and .ladder_es_up == [6144,8192] and .ladder_surch == [3072,2048,1792,1536] and .rounds_es == 1 and .rounds_surch == 1
       and (.surch_source | test("snap/c-20261209T030836Z-c")) and (.runner_deadline_s >= 17600 and .runner_deadline_s <= 17700))' "$OUT/dry-run.txt" > /dev/null 2>&1 \
  && ok "plan : rôle d, référence 10240 MiB, facteur 250 %, échelles, source du snapshot, échéance 18900 − 1200 s" || fail "plan : $(jq -c 'select(.plan != null)' "$OUT/dry-run.txt" 2>/dev/null)"
grep -E '^DRY docker' "$W/dry.err" | grep -v 'network create' > "$W/dry-docker.txt"
[ ! -s "$W/dry-docker.txt" ] && ok "--dry-run : aucune commande docker hors réseau" || fail "--dry-run : $(head -2 "$W/dry-docker.txt")"
grep -q 'DRY requêtes réelles' "$W/dry.err" && grep -q 'DRY sonde S3' "$W/dry.err" && grep -q 'dépôt en lecture seule' "$W/dry.err" \
  && ok "--dry-run : sonde S3, restauration en lecture seule et requêtes réelles annoncées" || fail "--dry-run : plan incomplet"

# ---- 3. contrat de preuve ----------------------------------------------------
log "cas 3 : expected-files-d.txt et --check-expected"
rm -rf "${OUT:?}"; mkdir -p "$OUT"
d --check-expected > /dev/null 2> "$W/ce1.err"; rc=$?
[ "$rc" -eq 1 ] && grep -q 'expected-files-d.txt' "$W/ce1.err" && ok "OUT vide : sortie 1, liste expected-files-d.txt" || fail "OUT vide : rc=$rc"
while IFS= read -r ligne; do
  case "$ligne" in ''|'#'*) continue ;; esac
  f=$OUT/${ligne//\*/x}; mkdir -p "$(dirname "$f")"; printf '{}\n' > "$f"
done < "$C/expected-files-d.txt"
d --check-expected > /dev/null 2> "$W/ce2.err"; rc=$?
[ "$rc" -eq 0 ] && ok "chaque motif présent : --check-expected sort en 0" || fail "motifs présents : rc=$rc"
for f in s3-probe.json snap-source.json realq-summary.json realq-private.json squeeze-es.json api-restored/compare.json; do
  grep -qx "$f" "$C/expected-files-d.txt" && ok "contrat : $f exigé" || fail "contrat : $f absent"
done
for f in bulk-surch.json snapshot-timing.json; do
  grep -qx "$f" "$C/expected-files-d.txt" && fail "contrat : $f exigé alors que D ne l'écrit pas" || ok "contrat : $f non exigé (pas d'ingestion ni de snapshot surch)"
done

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
cat > "$W/bin/s5cmd" <<'SH'
#!/usr/bin/env bash
# Faux s5cmd : `ls -e` rend $W/state/s5-ls (format s5cmd), le reste réussit.
printf '%s\n' "$*" >> "$W/s5.log"
case " $* " in *" ls "*) cat "$W/state/s5-ls" 2>/dev/null || exit 1 ;; esac
exit 0
SH
chmod +x "$W/bin/s5cmd"

# `lib '<script>'` : run-d.sh chargé en bibliothèque (RUN_D_AS_LIB=1).
lib() {
  rm -rf "${OUT:?}" "${W:?}/docker.log" "${W:?}/tsx.log" "${W:?}/cg-n" "${W:?}/private" "${W:?}/s5.log"
  find "${W:?}/state" -mindepth 1 -maxdepth 1 ! -name 's5-ls' -exec rm -f {} + 2>/dev/null
  mkdir -p "$OUT/run" "$W/state"
  W="$W" C="$C" PATH="$W/bin:$PATH" BENCH_IN="$IN" BENCH_OUT="$OUT" BENCH_RUN="$RUN" BENCH_PRIVATE="$W/private" \
  RUN_D_AS_LIB=1 EXPECT_COUNT=10 FAKE_COUNT="${FAKE_COUNT:-10}" env ${LIB_ENV:-} timeout 120 bash -c '
    set -uo pipefail
    . "$C/run-d.sh" || exit 90
    set +e
    log() { printf "[lib] %s\n" "$*" >&2; }
    phase() { printf "%s\n" "$1" >> "$OUT/phases.txt"; }
    record_caps() { :; }
    surch_conditions_record() { :; }
    ordered_sort_snapshot() { :; }
    drop_caches() { printf "drop_caches %s\n" "$1" >> "$W/docker.log"; DROP_APPLIED=true; }
    cgroup_mem() { local n; n=$(( $(cat "$W/cg-n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$W/cg-n"; echo "{\"file\":$(( n * 100 )),\"anon\":10,\"pgmajfault\":$n}"; }
    sleep() { :; }
    D_REF_CAP=10240
    '"$1"'
  '
}

# Échelle simulée : d_step lit le statut et le round de chaque cap dans
# $W/plan-<moteur> (« cap statut round »).
STUB_STEP='
  d_step() {
    local ligne; ligne=$(grep "^$2 " "$W/plan-$1" | head -1)
    D_STEP_STATUS=$(echo "$ligne" | cut -d" " -f2); D_STEP_STATUS=${D_STEP_STATUS:-fail}
    D_STEP_ROUND_S=$(echo "$ligne" | cut -d" " -f3); D_STEP_ROUND_S=${D_STEP_ROUND_S:-null}
    printf "%s %s %s %s\n" "$1" "$2" "$5" "$3" >> "$W/steps.log"
    jq -nc --argjson cap "$2" --arg status "$D_STEP_STATUS" --argjson round "$D_STEP_ROUND_S" --arg from "$5" --argjson tmo "$3" \
      "{cap_mib:\$cap, status:\$status, round_s:\$round, from:\$from, driver_timeout_s:\$tmo, cache:{drop_applied:true, drop_simulated:false, engines_running_at_drop:[], charged:true}}" >> "$OUT/squeeze-$1.jsonl"
  }
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + 100000 ))
'
LEG_CACHE='{"drop_applied":true,"drop_simulated":false,"engines_running_at_drop":[],"charged":true}'
verdict_plancher() {
  # verdict_plancher <moteur> : plancherEncadre + protocole (grille d de criteres.json).
  node --input-type=module -e "
    import { normaliserEtouffement, plancherEncadre, protocoleEtouffement } from '$C/verdict.mjs';
    import { readFileSync } from 'node:fs';
    const criteres = JSON.parse(readFileSync('$C/criteres.json', 'utf8'));
    const brut = JSON.parse(readFileSync('$OUT/squeeze-$1.json', 'utf8'));
    const e = normaliserEtouffement(brut);
    const r = plancherEncadre(e, criteres, criteres.p3.grilles_par_vm.d['$1']);
    const p = protocoleEtouffement(brut, criteres.p3.plancher_valide.d['$1']);
    console.log(JSON.stringify({ plancher: e.plancher, ok: r.ok, raison: r.raison, protocole: p && p.ok }));
  "
}

# ---- 4. échelles à référence ---------------------------------------------------
log "cas 4a : ES lent au cap de service → montée, premier pass encadré"
printf '10240 pass 600\n6144 pass 900\n8192 pass 700\n' > "$W/plan-es"
rm -f "$W/steps.log"
LIB_ENV="LEG_CACHE=$LEG_CACHE" lib "$STUB_STEP"'
  C_LEG_STATUS_es=pass; C_ROUND_S_es=2100; C_LEG_CACHE_es=$LEG_CACHE
  d_ladder es "6144 8192" "4096 3584 3072" sequential 0
' 2> "$W/c4a.err"
jq -e '.direction == "up" and .floor_mib == 6144 and .lower_bound_mib == 4608 and .stopped_by == "slow" and .reference.round_s == 600
       and ([.steps[] | select(.from == "load-leg")][0] | .status == "slow" and .leg_status == "pass" and .round_s == 2100)
       and .order_tested_mib == [6144] and .protocol_id == "d-cache-charged-ref-v1"' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "jambe 2100 s > 2,5 × 600 s : 4608 lent, montée 6144 → plancher 6144 (minorant 4608)" || fail "montée : $(jq -c '{direction, floor_mib, lower_bound_mib, stopped_by, order_tested_mib, ref:.reference.round_s}' "$OUT/squeeze-es.json" 2>/dev/null) $(tail -2 "$W/c4a.err")"
grep -q '^es 10240 reference ' "$W/steps.log" 2>/dev/null && ok "palier de référence 10240 MiB joué avant l'échelle" || fail "référence : $(cat "$W/steps.log" 2>/dev/null)"
grep -q '^es 6144 squeeze 1500$' "$W/steps.log" 2>/dev/null && ok "délai du palier = 250 % de la référence (1500 s)" || fail "délai : $(grep 6144 "$W/steps.log" 2>/dev/null)"
v=$(verdict_plancher es 2>&1)
echo "$v" | jq -e '.ok == true and .plancher == 6144 and .protocole == true' > /dev/null 2>&1 && ok "verdict.mjs : plancher ES 6144 encadré (grille d), protocole d-cache-charged-ref-v1 valide" || fail "verdict : $v"

log "cas 4b : ES servi au cap de service → descente séquentielle"
printf '10240 pass 600\n4096 pass 800\n3584 slow 1500\n' > "$W/plan-es"
rm -f "$W/steps.log"
LIB_ENV="LEG_CACHE=$LEG_CACHE" lib "$STUB_STEP"'
  C_LEG_STATUS_es=pass; C_ROUND_S_es=700; C_LEG_CACHE_es=$LEG_CACHE
  d_ladder es "6144 8192" "4096 3584 3072" sequential 0
' 2> "$W/c4b.err"
jq -e '.direction == "down" and .floor_mib == 4096 and .lower_bound_mib == 3584 and .stopped_by == "slow" and .order_tested_mib == [4096,3584] and .reference.round_s == 600' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "jambe 700 s ≤ 1500 s : descente 4096 pass, 3584 lent → plancher 4096" || fail "descente : $(jq -c '{direction, floor_mib, stopped_by, order_tested_mib}' "$OUT/squeeze-es.json" 2>/dev/null)"
v=$(verdict_plancher es 2>&1)
echo "$v" | jq -e '.ok == true and .plancher == 4096' > /dev/null 2>&1 && ok "verdict.mjs : plancher ES 4096 encadré" || fail "verdict : $v"

log "cas 4c : surch bas de grille d'abord puis dichotomie"
printf '10240 pass 380\n1536 fail 300\n2048 pass 390\n1792 fail 200\n' > "$W/plan-surch"
rm -f "$W/steps.log"
LIB_ENV="LEG_CACHE=$LEG_CACHE" lib "$STUB_STEP"'
  C_LEG_STATUS_surch=pass; C_ROUND_S_surch=400; C_LEG_CACHE_surch=$LEG_CACHE
  d_ladder surch "6144 8192" "3072 2048 1792 1536" bottom-first 0
' 2> "$W/c4c.err"
jq -e '.direction == "down" and .floor_mib == 2048 and .stopped_by == "fail" and .order_tested_mib == [1536,2048,1792] and .reference.round_s == 380' "$OUT/squeeze-surch.json" > /dev/null 2>&1 \
  && ok "surch : 1536 en échec, 2048 pass, 1792 en échec → plancher 2048 en 3 paliers" || fail "surch : $(jq -c '{floor_mib, stopped_by, order_tested_mib}' "$OUT/squeeze-surch.json" 2>/dev/null)"
v=$(verdict_plancher surch 2>&1)
echo "$v" | jq -e '.ok == true and .plancher == 2048' > /dev/null 2>&1 && ok "verdict.mjs : plancher surch 2048 encadré (grille d)" || fail "verdict : $v"
grep -q '^surch .* squeeze 950$' "$W/steps.log" 2>/dev/null && ok "délai surch = 250 % de 380 s (950 s, au-dessus du minimum)" || fail "délai surch : $(cat "$W/steps.log" 2>/dev/null)"

log "cas 4d : échéance, aucune référence, jambe coupée"
printf '10240 pass 600\n' > "$W/plan-es"
lib "$STUB_STEP"'
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + 100 ))
  C_LEG_STATUS_es=pass; C_ROUND_S_es=700
  d_ladder es "6144 8192" "4096" sequential 0
' 2> "$W/c4d.err"
jq -e '.stopped_by == "deadline" and .floor_mib == 4608 and .reference.round_s == 700 and .order_tested_mib == []' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "échéance avant la référence : la jambe sert de référence, descente coupée (deadline)" || fail "échéance : $(jq -c '{stopped_by, floor_mib, direction, r:.reference.round_s}' "$OUT/squeeze-es.json" 2>/dev/null)"
v=$(verdict_plancher es 2>&1)
echo "$v" | jq -e '.ok == false and (.raison | test("upper bound only"))' > /dev/null 2>&1 && ok "verdict.mjs : 4608 coupé par l'échéance = majorant seulement (OPEN)" || fail "verdict : $v"
lib "$STUB_STEP"'
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + 100 ))
  C_LEG_STATUS_es=slow; C_ROUND_S_es=
  d_ladder es "6144 8192" "4096" sequential 0
' 2> "$W/c4d2.err"
jq -e '.stopped_by == "no_reference" and .floor_mib == null and .direction == "none"' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "jambe lente et pas de temps pour la référence : aucun plancher (no_reference), jamais supposé" || fail "sans référence : $(jq -c '{stopped_by, floor_mib, direction}' "$OUT/squeeze-es.json" 2>/dev/null)"
printf '10240 pass 600\n6144 slow 2000\n8192 pass 700\n' > "$W/plan-es"
LIB_ENV="LEG_CACHE=$LEG_CACHE" lib "$STUB_STEP"'
  C_LEG_STATUS_es=slow; C_ROUND_S_es=; C_LEG_CACHE_es=$LEG_CACHE
  d_ladder es "6144 8192" "4096" sequential 0
' 2> "$W/c4e.err"
jq -e '.direction == "up" and .floor_mib == 8192 and .lower_bound_mib == 6144 and .stopped_by == "slow"' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "jambe coupée par son plafond (slow) : montée, 6144 lent, 8192 pass → plancher 8192" || fail "jambe lente : $(jq -c '{direction, floor_mib, stopped_by}' "$OUT/squeeze-es.json" 2>/dev/null)"
v=$(verdict_plancher es 2>&1)
echo "$v" | jq -e '.ok == true and .plancher == 8192' > /dev/null 2>&1 && ok "verdict.mjs : plancher 8192 encadré par 6144 lent" || fail "verdict : $v"

# ---- 5. palier réel ----------------------------------------------------------
log "cas 5 : d_step avec faux docker, curl et tsx"
printf 'ok\nerr\ntimeout\nok\n' > "$W/tsx-plan"
lib '
  DRIVER=x LOAD=y
  printf "1|t|1|/data/x\n" > "$W/state/fp-bench-surch-data"
  printf "INFO surch_api: index reopened dir=/data/indices/deces prefix_postings_on_disk=true id_maps_on_disk=true\n" > "$W/state/bench-surch.logs"
  d_step es 10240 900 0 reference; echo "$D_STEP_STATUS $D_STEP_ROUND_S" > "$OUT/s1"
  d_step es 4096 900 0 squeeze; echo "$D_STEP_STATUS" > "$OUT/s2"
  d_step es 3584 900 1 squeeze; echo "$D_STEP_STATUS" > "$OUT/s3"
  d_step surch 1536 900 0 squeeze; echo "$D_STEP_STATUS" > "$OUT/s4"
' 2> "$W/c5.err"
read -r st rs < "$OUT/s1" 2>/dev/null
[ "${st:-}" = pass ] && [[ "${rs:-}" =~ ^[0-9]+$ ]] && [ -s "$OUT/ref-es-10240.json" ] && ok "référence : pass, round mesuré (${rs}s), rapport ref-es-10240.json" || fail "référence : $(cat "$OUT/s1" 2>/dev/null) $(tail -2 "$W/c5.err")"
[ "$(cat "$OUT/s2" 2>/dev/null)" = fail ] && [ "$(cat "$OUT/s3" 2>/dev/null)" = deadline ] && ok "erreurs → fail ; délai raccourci par l'échéance → deadline (jamais slow)" || fail "statuts : $(cat "$OUT/s2" "$OUT/s3" 2>/dev/null | tr '\n' ' ')"
[ "$(cat "$OUT/s4" 2>/dev/null)" = pass ] && jq -se '.[0].leg == "squeeze-surch-1536" and .[0].status == "ok"' "$OUT/surch-readonly.jsonl" > /dev/null 2>&1 \
  && jq -se '.[0].leg == "squeeze-surch-1536" and .[0].status == "ok"' "$OUT/surch-index-reopen.jsonl" > /dev/null 2>&1 \
  && ok "palier surch : volume inchangé, ligne de réouverture relevée" || fail "palier surch : $(cat "$OUT/s4" 2>/dev/null)"
jq -se '.[0].from == "reference" and .[0].cap_mib == 10240 and .[0].heap_mib == 5120 and (.[0].round_s | type) == "number" and .[0].cache.drop_applied == true' "$OUT/squeeze-es.jsonl" > /dev/null 2>&1 \
  && ok "ligne de palier : from reference, tas cap/2, round, cache vidé" || fail "ligne : $(head -1 "$OUT/squeeze-es.jsonl" 2>/dev/null | cut -c1-300)"
grep -q -- '--memory 10240m' "$W/docker.log" && grep -q 'ES_JAVA_OPTS=-Xms5120m -Xmx5120m' "$W/docker.log" && ok "ES à 10240 MiB : conteneur neuf, tas 5120m" || fail "docker : $(grep -- '--memory' "$W/docker.log" | head -1 | cut -c1-200)"

# ---- 6. snapshot de C --------------------------------------------------------
log "cas 6 : liste du snapshot de C, repli"
printf '2026/12/09 03:10:00  e1  100  index-0\n2026/12/09 03:10:00  e2  200  blobs/a\n' > "$W/state/s5-ls"
sha=$(printf 'blobs/a 200 e2\nindex-0 100 e1\n' | sha256sum | cut -d' ' -f1)
LIB_ENV="SNAP_SOURCE_OBJECTS=2 SNAP_SOURCE_BYTES=300 SNAP_SOURCE_LISTING_SHA256=$sha" lib '
  S3_ON=1 S3_BUCKET=b S3_ENDPOINT=http://x
  restore_surch() { echo restore >> "$W/docker.log"; }
  c_reopen_check() { :; }
  stop_engine() { :; }
  d_surch_restore
' 2> "$W/c6a.err"
jq -e '.status == "ok" and .surch_source == "restore" and .intact_before == true and .unchanged_after == true and .repository.readonly == true' "$OUT/snap-source.json" > /dev/null 2>&1 \
  && grep -qx restore "$W/docker.log" && ok "liste conforme (objets, octets, empreinte) : restauration, snap-source.json ok" || fail "snapshot conforme : $(jq -c . "$OUT/snap-source.json" 2>/dev/null | cut -c1-300) $(tail -2 "$W/c6a.err")"
grep -q 'ls -e s3://b/snap/c-20261209T030836Z-c/\*' "$W/s5.log" 2>/dev/null && ok "liste lue sous snap/c-20261209T030836Z-c (préfixe réel du snapshot de C)" || fail "s5cmd : $(cat "$W/s5.log" 2>/dev/null)"
LIB_ENV="SNAP_SOURCE_OBJECTS=3 SNAP_SOURCE_BYTES=300 SNAP_SOURCE_LISTING_SHA256=$sha" lib '
  S3_ON=1 S3_BUCKET=b S3_ENDPOINT=http://x
  restore_surch() { echo restore >> "$W/docker.log"; }
  d_surch_restore
' 2> "$W/c6b.err"
jq -e '.status == "fallback_ingest" and .surch_source == "ingest" and .intact_before == false' "$OUT/snap-source.json" > /dev/null 2>&1 \
  && ! grep -qx restore "$W/docker.log" 2>/dev/null && ok "liste différente : aucune restauration, repli ingestion signalé" || fail "repli : $(jq -c "{status, surch_source, intact_before, checks}" "$OUT/snap-source.json" 2>/dev/null) docker:$(cat "$W/docker.log" 2>/dev/null | tr "\n" " ")"
grep -q 'readonly:\$ro' "$C/run-b.sh" && grep -q 's3_repo_body true' "$C/run-b.sh" && ok "dépôt de restauration déclaré readonly:true (s3_repo_body true)" || fail "dépôt en lecture seule non prouvé"
grep -qE '^[[:space:]]*(snapshot_surch|lib_snapshot_surch)([[:space:]]|$)' "$C/run-d.sh" && fail "run-d appelle un snapshot" || ok "run-d n'appelle aucun snapshot"

# ---- 7. requêtes réelles -------------------------------------------------------
log "cas 7 : requêtes réelles, valeurs hors des preuves"
mkdir -p "$IN/private/realq"
{
  jq -nc '{endpoint:"GET /search", count:3, statuses:{"200":3}, es:{size:2, query:{bool:{must:[{match:{PRENOM_NOM:"ZZTESTNAME ALPHA"}}, {prefix:{DATE_NAISSANCE:"1936"}}]}}}}'
  jq -nc '{endpoint:"GET /search", count:1, statuses:{"422":1}, es:{size:2, query:{bool:{must:[{match:{PRENOM_NOM:"ZZTESTNAME BETA"}}]}}}}'
  jq -nc '{endpoint:"GET /search", count:1, statuses:{"200":1}, es:{size:2, query:{bool:{must:[{match:{PRENOM_NOM:"ZZTESTNAME GAMMA"}}, {prefix:{DATE_DECES:"2024011"}}]}}}}'
  jq -nc '{endpoint:"GET /id/:id", count:1, reason:"no body"}'
} > "$IN/private/realq/es-requests.ndjson"
cat > "$W/fake-es.mjs" <<'NODE'
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const [portFile, mode] = process.argv.slice(2);
const srv = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    const hits = mode === 'surch' ? [{ _id: 'b', _score: 2 }, { _id: 'a', _score: 2 }] : [{ _id: 'a', _score: 2 }, { _id: 'b', _score: 2 }];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ took: 1, hits: { total: { value: 2, relation: 'eq' }, max_score: 2, hits } }));
  });
});
srv.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(srv.address().port)));
NODE
rm -f "$W/port-es" "$W/port-surch"
node "$W/fake-es.mjs" "$W/port-es" es & PID_ES=$!
node "$W/fake-es.mjs" "$W/port-surch" surch & PID_SU=$!
for _i in $(seq 1 50); do [ -s "$W/port-es" ] && [ -s "$W/port-surch" ] && break; /bin/sleep 0.1; done
# Fixture mapping minimale établie par la suite (bornes index_prefixes 4–6 de
# DATE_NAISSANCE/DATE_DECES, celles de mapping_real.json) : le cas n'exerce que
# la garde des préfixes de realq prepare, sur corps synthétiques et faux moteurs.
printf '%s\n' '{"mappings":{"properties":{"DATE_NAISSANCE":{"index_prefixes":{"min_chars":4,"max_chars":6}},"DATE_DECES":{"index_prefixes":{"min_chars":4,"max_chars":6}}}}}' > "$W/mapping_real.json"
LIB_ENV="MAPPING=$W/mapping_real.json REALQ_FILE=$IN/private/realq/es-requests.ndjson" lib '
  ES_URL=http://127.0.0.1:$(cat "$W/port-es"); SURCH_URL=http://127.0.0.1:$(cat "$W/port-surch")
  printf "1|t|1|/data/x\n" > "$W/state/fp-bench-surch-data"
  d_start_service() { :; }
  stop_all_engines() { :; }
  stop_engine() { :; }
  c_reopen_check() { :; }
  PUSH=0
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + 100000 ))
  d_realq_prepare
  d_realq
  d_pack_private
  tar --zstd -cf "$W/public.tar.zst" -C "$OUT" .
' 2> "$W/c7.err"
kill "$PID_ES" "$PID_SU" 2>/dev/null; wait "$PID_ES" "$PID_SU" 2>/dev/null
jq -e '.planned == 2' "$OUT/realq-prep.json" > /dev/null 2>&1 && ok "préparation : 2 requêtes planifiées, préfixe DATE_DECES de 7 exclu" || fail "préparation : $(jq -c '{planned, excluded}' "$OUT/realq-prep.json" 2>/dev/null) $(tail -2 "$W/c7.err")"
[ -s "$W/private/realq/plan.jsonl" ] && [ -s "$W/private/realq/es.jsonl" ] && [ -s "$W/private/realq/surch.jsonl" ] && [ -s "$W/private/realq/details.jsonl" ] \
  && ok "plan, captures ES et surch, détails : sous BENCH_PRIVATE" || fail "fichiers privés : $(ls "$W/private/realq" 2>/dev/null | tr '\n' ' ')"
[ -s "$OUT/realq-summary.json" ] && [ -s "$OUT/realq-es-meta.json" ] && [ -s "$OUT/realq-surch-meta.json" ] && ok "résumé et méta (comptes) dans les preuves" || fail "résumé : $(ls "$OUT" | grep realq | tr '\n' ' ')"
jq -e '.status == "ok" and .pushed == false and (.archive | endswith("-private.tar.zst"))' "$OUT/realq-private.json" > /dev/null 2>&1 \
  && ls "$RUN"/private-pack/*-private.tar.zst > /dev/null 2>&1 && ok "archive privée écrite hors de \$OUT, référencée par realq-private.json" || fail "archive privée : $(cat "$OUT/realq-private.json" 2>/dev/null)"
if grep -rq 'ZZTESTNAME' "$OUT" 2>/dev/null || tar --zstd -xOf "$W/public.tar.zst" 2>/dev/null | grep -q 'ZZTESTNAME' || grep -q 'ZZTESTNAME' "$W/c7.err"; then
  fail "une valeur des requêtes réelles fuit dans les preuves ou le journal"
else
  ok "aucune valeur des requêtes réelles dans \$OUT, l'archive publique ni le journal"
fi
tar --zstd -tf "$(ls "$RUN"/private-pack/*-private.tar.zst 2>/dev/null | head -1)" 2>/dev/null | grep -q 'realq/plan.jsonl' && ok "l'archive privée porte le plan et les captures" || fail "archive privée incomplète"

# ---- 8. analysis-c F1 ----------------------------------------------------------
log "cas 8 : témoins dans la parité restaurée"
awk '/^restored_parity_run\(\)/,/^}/' "$C/run-b.sh" | grep -q -- '--temoins' && ok "restored_parity_run passe --temoins (id_get sur l'UID réel)" || fail "restored_parity_run sans --temoins"

# ---- 9. sonde de l'agrégat non borné ---------------------------------------
log "cas 9 : sonde agg sexe × nom plafonnée, pile éteinte après chaque moteur"
cat > "$W/fake-agg.mjs" <<'NODE'
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const srv = createServer((req, res) => {
  req.on('data', () => {}); req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const b = (n) => JSON.stringify({ key: { sex: 'F', lastName: 'N' + n }, doc_count: 1 });
    res.end('{"request":{},"response":{"total":3,"cardinality":{},"aggregations":[' + [b(1), b(2), b(3)].join(',') + '],"delay": 1}}');
  });
});
srv.listen(0, '127.0.0.1', () => writeFileSync(process.argv[2], String(srv.address().port)));
NODE
rm -f "$W/port-agg"
node "$W/fake-agg.mjs" "$W/port-agg" & PID_AGG=$!
for _i in $(seq 1 50); do [ -s "$W/port-agg" ] && break; /bin/sleep 0.1; done
LIB_ENV="API_ES_PORT=$(cat "$W/port-agg") API_SURCH_PORT=$(cat "$W/port-agg")" lib '
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + 100000 ))
  printf "1|t|1|/data/x\n" > "$W/state/fp-bench-surch-data"
  echo true > "$W/state/bench-es"; echo true > "$W/state/bench-surch"
  ext_up() { echo "ext_up $1" >> "$W/ext.log"; }
  ext_down() { echo "ext_down $1" >> "$W/ext.log"; }
  stop_all_engines() { :; }
  d_start_service() { echo "start $1" >> "$W/ext.log"; }
  rm -f "$W/ext.log"
  d_agg_sonde
' 2> "$W/c9.err"
kill "$PID_AGG" 2>/dev/null; wait "$PID_AGG" 2>/dev/null
jq -e '.complete == true and .buckets == 3 and .pages == 1 and .case == "agg_post_sex_lastname" and .label == "es"' "$OUT/agg-sonde-es.json" > /dev/null 2>&1 \
  && jq -e '.complete == true and .label == "surch"' "$OUT/agg-sonde-surch.json" > /dev/null 2>&1 \
  && ok "sonde : ES et surch, buckets comptés, pages et ms/page inscrites" || fail "sonde : $(cat "$OUT/agg-sonde-es.json" 2>/dev/null | head -c 300) $(tail -2 "$W/c9.err")"
[ "$(tr '\n' ' ' < "$W/ext.log" 2>/dev/null)" = "ext_up es ext_down es ext_up surch ext_down surch " ] \
  && ok "pile backend éteinte après chaque sonde (aucune boucle de pages laissée sur le moteur)" || fail "piles : $(tr '\n' ' ' < "$W/ext.log" 2>/dev/null)"
jq -se 'map(select(.leg == "agg-sonde")) | length == 1 and .[0].status == "ok"' "$OUT/surch-readonly.jsonl" > /dev/null 2>&1 \
  && ok "sonde surch : volume inchangé (lecture seule)" || fail "sonde surch : empreinte absente"
lib '
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + 60 ))
  d_agg_sonde
' 2> "$W/c9b.err"
jq -e '.status == "not_run" and .reason == "deadline"' "$OUT/agg-sonde-es.json" > /dev/null 2>&1 && ok "échéance proche : sonde sautée, inscrite not_run" || fail "sonde sans temps : $(cat "$OUT/agg-sonde-es.json" 2>/dev/null)"
grep -q "agg_post_sex_lastname'" "$C/../cas.mjs" && node --input-type=module -e "
  import { casDeBase } from '$C/../cas.mjs';
  process.exit(casDeBase().some((c) => c.id === 'agg_post_sex_lastname') ? 1 : 0);
" && ok "parité : agg_post_sex_lastname hors du catalogue (sonde seule)" || fail "parité : le cas non borné est encore au catalogue"

if [ "$RC" = 0 ]; then log "recette : tout vert"; else log "recette : ÉCHEC"; fi
exit "$RC"
