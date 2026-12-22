#!/usr/bin/env bash
# run-e.test.sh — recette de run-e.sh (VM E) sans conteneur, sans VM, sans S3.
# Référence : tmp/studies/es-to-rust/campaign-v1/run-e-readme.md.
#
# Ce que la recette prouve :
#   1. lecture, aide, arguments refusés ;
#   2. `--dry-run` : ordre de la VM E (requêtes réelles AVANT les échelles,
#      référence ES AVANT la jambe ES, ES avant surch), plan (8 h, palier max) ;
#   3. contrat de preuve (expected-files-e.txt) ;
#   4. ES : référence d'abord, jambe plafonnée à 2,5 × la référence et jugée
#      contre elle, montée ; plancher encadré lu par verdict.mjs (grille e) ;
#   5. requêtes réelles : 422 de côté, redémarrage unique de surch à la
#      première erreur réseau, reprise après la requête fautive (forme seule
#      inscrite), classe prefix-oob rejouée, aucune valeur dans $OUT.
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/.
set -uo pipefail

C=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$C/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$C/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-run-e}
IN=$W/in
RUN=$W/run
OUT=$W/out

log() { printf '[run-e.test] %s\n' "$*"; }
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
RC=0

rm -rf "${W:?}"
mkdir -p "$IN" "$RUN" "$OUT" "$W/bin" "$W/state"

e() {
  BENCH_IN="$IN" BENCH_OUT="$OUT" BENCH_RUN="$RUN" BENCH_PRIVATE="$W/private" timeout 120 bash "$C/run-e.sh" "$@"
}

# ---- 1. lecture, aide, arguments refusés -------------------------------------
log "cas 1 : bash -n, --help, arguments refusés"
bash -n "$C/run-e.sh" 2> "$W/syntax.log" && ok "bash -n" || fail "bash -n (voir $W/syntax.log)"
if e --help > "$W/help.txt" 2>&1; then ok "--help sort en 0"; else fail "--help ne sort pas en 0"; fi
for motif in 'ref-es-<MiB>' 'realq' '422' 'prefix-oob' 'RUN_MAX_S=28800' '1fd9812'; do
  grep -qF -- "$motif" "$W/help.txt" && ok "aide : $motif documenté" || fail "aide : $motif absent"
done
e --pas-un-drapeau > /dev/null 2> "$W/bad.err"; rc=$?
[ "$rc" -eq 2 ] && grep -q 'usage :' "$W/bad.err" && ok "argument inconnu : sortie 2 et usage" || fail "argument inconnu : rc=$rc"

# ---- 2. plan à blanc ---------------------------------------------------------
log "cas 2 : --dry-run"
e --dry-run > "$W/dry.out" 2> "$W/dry.err"; rc=$?
[ "$rc" -eq 0 ] && ok "--dry-run sort en 0" || fail "--dry-run sort en $rc ($(tail -3 "$W/dry.err" | tr '\n' ' '))"
ordre=$(jq -r 'select(.phase != null) | .phase' "$OUT/dry-run.txt" 2>/dev/null | grep -vE '^(sampler-on|load-corpus|load-driver)$' | tr '\n' ' ')
attendu='s3-probe surch-restore ingest idle realq ref-es-10240 es-load squeeze-es-6144 squeeze-es-8192 squeeze-es-4096 squeeze-es-3584 squeeze-es-3072 squeeze-es-2560 squeeze-es-2048 squeeze-es-1536 squeeze-es-1024 squeeze-es-512 surch-load ref-surch-10240 squeeze-surch-3072 squeeze-surch-2048 squeeze-surch-1792 squeeze-surch-1536 parity restored-parity agg-sonde pack '
[ "$ordre" = "$attendu" ] && ok "ordre de la VM E (requêtes réelles avant les échelles, référence ES avant la jambe, ES avant surch)" || fail "ordre : $ordre"
jq -s -e 'map(select(.plan != null)) | length == 1 and (.[0].plan | .role == "e" and .ladder_surch == [3072,2048,1792,1536] and .reference_cap_mib == 10240 and .step_max_s == 14400 and .realq_budget_s.es >= 1200
       and .realq_exclude_prod_status == "422" and (.runner_deadline_s >= 27500 and .runner_deadline_s <= 27600))' "$OUT/dry-run.txt" > /dev/null 2>&1 \
  && ok "plan : rôle e, référence 10240, palier max 14400 s, ES ≥ 1200 s de requêtes réelles, 422 de côté, échéance 28800 − 1200 s" || fail "plan : $(jq -c 'select(.plan != null)' "$OUT/dry-run.txt" 2>/dev/null)"
grep -E '^DRY docker' "$W/dry.err" | grep -v 'network create' > "$W/dry-docker.txt"
[ ! -s "$W/dry-docker.txt" ] && ok "--dry-run : aucune commande docker hors réseau" || fail "--dry-run : $(head -2 "$W/dry-docker.txt")"

# ---- 3. contrat de preuve ----------------------------------------------------
log "cas 3 : expected-files-e.txt"
rm -rf "${OUT:?}"; mkdir -p "$OUT"
e --check-expected > /dev/null 2> "$W/ce1.err"; rc=$?
[ "$rc" -eq 1 ] && grep -q 'expected-files-e.txt' "$W/ce1.err" && ok "OUT vide : sortie 1, liste expected-files-e.txt" || fail "OUT vide : rc=$rc"
while IFS= read -r ligne; do
  case "$ligne" in ''|'#'*) continue ;; esac
  f=$OUT/${ligne//\*/x}; mkdir -p "$(dirname "$f")"; printf '{}\n' > "$f"
done < "$C/expected-files-e.txt"
e --check-expected > /dev/null 2> "$W/ce2.err"; rc=$?
[ "$rc" -eq 0 ] && ok "chaque motif présent : --check-expected sort en 0" || fail "motifs présents : rc=$rc"
for f in realq-oob-summary.json realq-restarts.json squeeze-es.json agg-sonde-surch.json; do
  grep -qx "$f" "$C/expected-files-e.txt" && ok "contrat : $f exigé" || fail "contrat : $f absent"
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

# `lib '<script>'` : run-e.sh chargé en bibliothèque (RUN_E_AS_LIB=1).
lib() {
  rm -rf "${OUT:?}" "${W:?}/docker.log" "${W:?}/tsx.log" "${W:?}/cg-n" "${W:?}/private" "${W:?}/s5.log"
  find "${W:?}/state" -mindepth 1 -maxdepth 1 ! -name 's5-ls' -exec rm -f {} + 2>/dev/null
  mkdir -p "$OUT/run" "$W/state"
  W="$W" C="$C" PATH="$W/bin:$PATH" BENCH_IN="$IN" BENCH_OUT="$OUT" BENCH_RUN="$RUN" BENCH_PRIVATE="$W/private" \
  RUN_E_AS_LIB=1 EXPECT_COUNT=10 FAKE_COUNT="${FAKE_COUNT:-10}" env ${LIB_ENV:-} timeout 120 bash -c '
    set -uo pipefail
    . "$C/run-e.sh" || exit 90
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


# ---- 4. ES : référence d'abord, jambe jugée, montée ---------------------------
log "cas 4 : référence ES avant la jambe, jambe plafonnée à 2,5 × la référence, montée"
printf '10240 pass 600\n6144 pass 900\n8192 pass 700\n' > "$W/plan-es"
rm -f "$W/steps.log"
LIB_ENV="LEG_CACHE=$LEG_CACHE" lib "$STUB_STEP"'
  c_service_leg() { echo "leg $1 T_LOAD=$T_LOAD ROUNDS=$ROUNDS" >> "$W/steps.log"; C_LEG_STATUS_es=slow; C_ROUND_S_es=; C_LEG_CACHE_es=$LEG_CACHE; }
  e_es 0
' 2> "$W/c4.err"
head -2 "$W/steps.log" 2>/dev/null | tr '\n' '|' > "$W/ordre-es.txt"
grep -q '^es 10240 reference .*|leg es T_LOAD=1800 ROUNDS=1|$' "$W/ordre-es.txt" \
  && ok "référence 10240 jouée AVANT la jambe ; jambe plafonnée à 2,5 × 600 s + 300 s (1800 s)" || fail "ordre ES : $(cat "$W/ordre-es.txt")"
jq -e '.direction == "up" and .floor_mib == 6144 and .lower_bound_mib == 4608 and .stopped_by == "slow" and .reference.round_s == 600
       and ([.steps[] | select(.from == "reference")] | length) == 1 and .protocol_id == "e-cache-charged-ref-v1"' "$OUT/squeeze-es.json" > /dev/null 2>&1 \
  && ok "jambe coupée (lente) : montée 6144 pass → plancher 6144, référence gardée dans le rapport" || fail "échelle ES : $(jq -c '{direction, floor_mib, stopped_by, order_tested_mib, ref:.reference, n:(.steps|length)}' "$OUT/squeeze-es.json" 2>/dev/null) $(tail -2 "$W/c4.err")"
v=$(node --input-type=module -e "
  import { normaliserEtouffement, plancherEncadre, protocoleEtouffement } from '$C/verdict.mjs';
  import { readFileSync } from 'node:fs';
  const criteres = JSON.parse(readFileSync('$C/criteres.json', 'utf8'));
  const brut = JSON.parse(readFileSync('$OUT/squeeze-es.json', 'utf8'));
  const e = normaliserEtouffement(brut);
  console.log(JSON.stringify({ ok: plancherEncadre(e, criteres, criteres.p3.grilles_par_vm.e.es).ok, protocole: protocoleEtouffement(brut, criteres.p3.plancher_valide.e.es).ok }));
" 2>&1)
echo "$v" | jq -e '.ok == true and .protocole == true' > /dev/null 2>&1 && ok "verdict.mjs : plancher ES encadré sur la grille e, protocole e-cache-charged-ref-v1" || fail "verdict e : $v"
grep -q 'D_STEP_MAX_S=${D_STEP_MAX_S:-14400}' "$C/run-e.sh" && ok "palier max 14400 s (≥ 2,5 × une référence ES de 96 min)" || fail "palier max absent"

log "cas 4b : échelle surch de E (pivot 1792 ; lent → 2048 puis 3072), plancher encadré sur la grille e"
printf '10240 pass 380\n1792 slow 1000\n2048 pass 500\n' > "$W/plan-surch"
rm -f "$W/steps.log"
LIB_ENV="LEG_CACHE=$LEG_CACHE" lib "$STUB_STEP"'
  C_LEG_STATUS_surch=pass; C_ROUND_S_surch=400; C_LEG_CACHE_surch=$LEG_CACHE
  d_ladder surch "$LADDER_ES_UP" "$LADDER_SURCH" "$D_SURCH_DOWN_MODE" 0
' 2> "$W/c4b.err"
jq -e '.direction == "down" and .floor_mib == 2048 and .lower_bound_mib == 1792 and .stopped_by == "slow" and .order_tested_mib == [1792,2048]' "$OUT/squeeze-surch.json" > /dev/null 2>&1 \
  && ok "surch : pivot 1792 lent → 2048 pass → plancher 2048 (1536 et 3072 non joués)" || fail "surch E : $(jq -c '{direction, floor_mib, stopped_by, order_tested_mib}' "$OUT/squeeze-surch.json" 2>/dev/null) $(tail -2 "$W/c4b.err")"
v=$(node --input-type=module -e "
  import { normaliserEtouffement, plancherEncadre } from '$C/verdict.mjs';
  import { readFileSync } from 'node:fs';
  const criteres = JSON.parse(readFileSync('$C/criteres.json', 'utf8'));
  const e = normaliserEtouffement(JSON.parse(readFileSync('$OUT/squeeze-surch.json', 'utf8')));
  console.log(JSON.stringify(plancherEncadre(e, criteres, criteres.p3.grilles_par_vm.e.surch)));
" 2>&1)
echo "$v" | jq -e '.ok == true' > /dev/null 2>&1 && ok "verdict.mjs : plancher surch 2048 encadré par 1792 lent (grille e)" || fail "verdict surch e : $v"

printf '10240 pass 380\n1792 pass 450\n1536 slow 1200\n' > "$W/plan-surch"
LIB_ENV="LEG_CACHE=$LEG_CACHE" lib "$STUB_STEP"'
  C_LEG_STATUS_surch=pass; C_ROUND_S_surch=400; C_LEG_CACHE_surch=$LEG_CACHE
  d_ladder surch "$LADDER_ES_UP" "$LADDER_SURCH" "$D_SURCH_DOWN_MODE" 0
' 2> "$W/c4c.err"
jq -e '.floor_mib == 1792 and .lower_bound_mib == 1536 and .stopped_by == "slow" and .order_tested_mib == [1792,1536]' "$OUT/squeeze-surch.json" > /dev/null 2>&1 \
  && ok "surch : pivot 1792 tenu → 1536 lent → plancher 1792 encadré" || fail "pivot tenu : $(jq -c '{floor_mib, stopped_by, order_tested_mib}' "$OUT/squeeze-surch.json" 2>/dev/null)"
printf '10240 pass 380\n1792 fail 300\n2048 fail 300\n3072 fail 300\n' > "$W/plan-surch"
LIB_ENV="LEG_CACHE=$LEG_CACHE" lib "$STUB_STEP"'
  C_LEG_STATUS_surch=pass; C_ROUND_S_surch=400; C_LEG_CACHE_surch=$LEG_CACHE
  d_ladder surch "$LADDER_ES_UP" "$LADDER_SURCH" "$D_SURCH_DOWN_MODE" 0
' 2> "$W/c4d.err"
jq -e '.floor_mib == 4608 and .lower_bound_mib == 3072 and .stopped_by == "fail" and .order_tested_mib == [1792,2048,3072]' "$OUT/squeeze-surch.json" > /dev/null 2>&1 \
  && ok "surch : 1792, 2048, 3072 en échec → plancher 4608 encadré par 3072" || fail "pivot remonté : $(jq -c '{floor_mib, stopped_by, order_tested_mib}' "$OUT/squeeze-surch.json" 2>/dev/null)"

# ---- 5. requêtes réelles : 422, redémarrage unique, prefix-oob ----------------
log "cas 5 : requêtes réelles (422 de côté, redémarrage unique, prefix-oob), aucune valeur dans les preuves"
mkdir -p "$IN/private/realq"
{
  jq -nc '{endpoint:"GET /search", count:3, statuses:{"200":3}, es:{size:2, query:{bool:{must:[{match:{PRENOM_NOM:"ZZTESTNAME ALPHA"}}]}}}}'
  jq -nc '{endpoint:"GET /search", count:2, statuses:{"200":2}, es:{size:2, sort:[{"NOM.raw":"asc"}], query:{bool:{must:[{match:{PRENOM_NOM:"ZZKILL ZZTESTNAME"}}]}}}}'
  jq -nc '{endpoint:"GET /search", count:1, statuses:{"200":1}, es:{size:2, query:{bool:{must:[{match:{PRENOM_NOM:"ZZTESTNAME GAMMA"}}]}}}}'
  jq -nc '{endpoint:"GET /search", count:5, statuses:{"422":5}, es:{size:2, query:{bool:{must:[{match:{PRENOM_NOM:"ZZTESTNAME REFUS"}}]}}}}'
} > "$IN/private/realq/es-requests.ndjson"
{
  jq -nc '{endpoint:"GET /search (synthetic prefix-oob)", count:1, statuses:{}, synthetic:true, es:{size:2, query:{bool:{must:[{prefix:{DATE_NAISSANCE:"193"}}]}}}}'
  jq -nc '{endpoint:"GET /search (synthetic prefix-oob)", count:1, statuses:{}, synthetic:true, es:{size:2, query:{bool:{must:[{prefix:{DATE_DECES:"2023120"}}]}}}}'
} > "$W/oob.ndjson"
cat > "$W/fake-engine.mjs" <<'NODE'
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const [portFile, mode] = process.argv.slice(2);
let tue = false;
const srv = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    // surch : la première requête « ZZKILL » coupe la connexion (moteur tué).
    if (mode === 'surch' && !tue && b.includes('ZZKILL')) { tue = true; req.socket.destroy(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ took: 1, hits: { total: { value: 2, relation: 'eq' }, max_score: 2, hits: [{ _id: 'a', _score: 2 }, { _id: 'b', _score: 1 }] } }));
  });
});
srv.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(srv.address().port)));
NODE
rm -f "$W/port-es" "$W/port-surch"
node "$W/fake-engine.mjs" "$W/port-es" es & PID_ES=$!
node "$W/fake-engine.mjs" "$W/port-surch" surch & PID_SU=$!
for _i in $(seq 1 50); do [ -s "$W/port-es" ] && [ -s "$W/port-surch" ] && break; /bin/sleep 0.1; done
# Fixture mapping minimale établie par la suite (bornes index_prefixes 4–6 de
# DATE_NAISSANCE/DATE_DECES, celles de mapping_real.json) : le cas n'exerce que
# la garde des préfixes de realq prepare, sur corps synthétiques et faux moteurs.
printf '%s\n' '{"mappings":{"properties":{"DATE_NAISSANCE":{"index_prefixes":{"min_chars":4,"max_chars":6}},"DATE_DECES":{"index_prefixes":{"min_chars":4,"max_chars":6}}}}}' > "$W/mapping_real.json"
LIB_ENV="MAPPING=$W/mapping_real.json REALQ_FILE=$IN/private/realq/es-requests.ndjson E_OOB_FILE=$W/oob.ndjson" lib '
  ES_URL=http://127.0.0.1:$(cat "$W/port-es"); SURCH_URL=http://127.0.0.1:$(cat "$W/port-surch")
  printf "1|t|1|/data/x\n" > "$W/state/fp-bench-surch-data"
  d_start_service() { echo "start $1" >> "$W/starts.log"; }
  stop_all_engines() { :; }
  c_reopen_check() { :; }
  PUSH=0
  e_realq_prepare
  e_realq
  d_pack_private
  tar --zstd -cf "$W/public.tar.zst" -C "$OUT" .
' 2> "$W/c5.err"
kill "$PID_ES" "$PID_SU" 2>/dev/null; wait "$PID_ES" "$PID_SU" 2>/dev/null
jq -e '.planned == 3 and ((.excluded | to_entries | map(select(.key | test("422"))) | map(.value) | add) == 1)' "$OUT/realq-prep.json" > /dev/null 2>&1 \
  && ok "préparation : corps refusés en 422 par la production mis de côté (1), 3 planifiés" || fail "préparation : $(jq -c '{planned, excluded}' "$OUT/realq-prep.json" 2>/dev/null) $(tail -2 "$W/c5.err")"
jq -e '.planned == 2' "$OUT/realq-oob-prep.json" > /dev/null 2>&1 && ok "classe prefix-oob : 2 corps synthétiques (préfixes de 3 et 7) gardés" || fail "oob : $(jq -c . "$OUT/realq-oob-prep.json" 2>/dev/null | head -c 300)"
jq -e '[.runs[] | select(.class == "main" and .engine == "surch")][0] | .restarted == true and .resumed == true and .killer.shape != null and (.killer.i | type) == "number"' "$OUT/realq-restarts.json" > /dev/null 2>&1 \
  && [ "$(grep -c '^start surch' "$W/starts.log")" -ge 2 ] \
  && ok "surch tombé sur une requête : redémarré une fois, reprise après elle, forme de la requête inscrite" || fail "redémarrage : $(jq -c '.runs' "$OUT/realq-restarts.json" 2>/dev/null | head -c 400) starts=$(tr '\n' ' ' < "$W/starts.log" 2>/dev/null)"
jq -e '.coverage.compared == 3' "$OUT/realq-summary.json" > /dev/null 2>&1 && ok "les 3 requêtes comparées (la fautive comptée en erreur côté surch, les suivantes jouées)" || fail "couverture : $(jq -c '.coverage' "$OUT/realq-summary.json" 2>/dev/null)"
jq -e '.coverage.compared == 2' "$OUT/realq-oob-summary.json" > /dev/null 2>&1 && ok "classe prefix-oob rejouée sur ES et surch" || fail "oob : $(jq -c '.coverage' "$OUT/realq-oob-summary.json" 2>/dev/null)"
if grep -rq 'ZZTESTNAME\|ZZKILL' "$OUT" 2>/dev/null || tar --zstd -xOf "$W/public.tar.zst" 2>/dev/null | grep -q 'ZZTESTNAME\|ZZKILL' || grep -q 'ZZTESTNAME\|ZZKILL' "$W/c5.err"; then
  fail "une valeur des requêtes réelles fuit dans les preuves ou le journal"
else
  ok "aucune valeur des requêtes réelles dans \$OUT, l'archive publique ni le journal (forme seule de la requête fautive)"
fi

if [ "$RC" = 0 ]; then log "recette : tout vert"; else log "recette : ÉCHEC"; fi
exit "$RC"
