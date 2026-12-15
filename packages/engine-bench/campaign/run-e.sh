#!/usr/bin/env bash
# run-e.sh — runner de la VM E (campaign v1) : troisième VM de confirmation
# payante, image surch main 1fd9812 (tri par nom #30, préfixes de date #29 ;
# digest et env du manifeste), même VM (BASIC3-X4C-16G, 1 CPU et 4608 MiB par
# moteur au cap de service), 8 h au plus.
# Référence : tmp/studies/es-to-rust/campaign-v1/run-e-readme.md (anglais).
#
# Ce script source run-d.sh (RUN_D_AS_LIB=1), qui source run-c.sh puis run-b.sh :
# restauration du snapshot de C en lecture seule, protocole de cache, règle de
# lenteur sur référence, gardes du bundle 19, parité (témoins, agrégats bornés),
# sonde de l'agrégat non borné, sonde S3, archive privée. Ce qui change par
# rapport à D (analysis-d) :
#   - budget 8 h (RUN_MAX_S=28800) ; réserves de fin recalées sur D (parité
#     9,8 min, parité restaurée 2,7, sonde d'agrégat 12,4) ; un palier n'est
#     plus coupé avant 2,5 × la référence (D_STEP_MAX_S 14400 : ES peut finir
#     `slow`) ;
#   - ordre P3 : référence ES à 10240 MiB D'ABORD, puis la jambe ES à 4608
#     jugée contre elle, puis l'échelle ES (montée 6144/8192 si 4608 est lent,
#     sinon descente), puis surch (jambe 4608, référence 10240, puis 1792 ;
#     1536 seulement s'il reste du temps, 2048 puis 3072 seulement si 1792 ne
#     tient pas : échelle conseillée par surch pour 1fd9812) ;
#   - requêtes réelles AVANT les échelles : corps refusés en 422 par la
#     production mis de côté, ES ≥ 1200 s, surch redémarré UNE fois à la
#     première erreur réseau (requête fautive inscrite par sa forme, sans
#     valeur), reprise après elle ; classe synthétique « prefix-oob » (40 corps
#     buildRequest, préfixes de date de 1, 2, 3 et 7 caractères, aucune valeur
#     personnelle) rejouée contre ES et surch.
#
#   s3-probe        débit S3 par plages
#   surch-restore   snapshot de C, liste vérifiée, dépôt en lecture seule
#   ingest          ES seul
#   idle            repos
#   realq           requêtes réelles (ES puis surch), puis classe prefix-oob
#   ref-es-<MiB>    palier de référence ES (avant la jambe)
#   es-load         jambe ES au cap de service, jugée contre la référence, échelle ES
#   surch-load      jambe surch, référence, échelle surch
#   parity          oracle + témoins + piles backend + replay --local
#   restored-parity replay --api --temoins sur l'index restauré
#   agg-sonde       agrégat sexe × nom non borné, 300 s par moteur
#   pack            preuves, archive publique, archive privée, poussée results/e
#
#   ./run-e.sh --dry-run | --check-expected | --local | --no-poweroff | --no-push
#   ./run-e.sh --phases=a,b --expect-count=N --corpus=<f> --scale=<l> --idle=S
#   ./run-e.sh --ladder-es-up="6144 8192" --ladder-es-down="…" --ladder-surch="…" --ref-mib=N
#   ./run-e.sh --no-realq --no-s3-probe
#
# Aucun `.env` n'est lu, aucun secret n'est affiché (règles de run-b.sh).
set -Eeuo pipefail
export LC_ALL=C
export HOME=${HOME:-/root}

IN=${BENCH_IN:-/srv/bench/in}
OUT=${BENCH_OUT:-/srv/bench/out}
RUN=${BENCH_RUN:-/srv/bench/run}
[ -s "$RUN/bench.env" ] && . "$RUN/bench.env"
E_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

# ---- valeurs du rôle e, posées AVANT les bibliothèques (`${X:-…}`) ------------
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-e}
EXPECTED_FILES=${EXPECTED_FILES:-$E_DIR/expected-files-e.txt}
RUN_MAX_S=${RUN_MAX_S:-28800}
# Réserves recalées sur D (fin mesurée ~39 min, dont requêtes réelles 13,5 min,
# qui passent AVANT les échelles sur E).
D_PACK_RESERVE_S=${D_PACK_RESERVE_S:-1200}
D_PARITY_EST_S=${D_PARITY_EST_S:-900}
D_RPARITY_EST_S=${D_RPARITY_EST_S:-300}
D_AGG_SONDE_EST_S=${D_AGG_SONDE_EST_S:-900}
# Un palier n'est jamais coupé avant 2,5 × la référence (D : 3600 < 2,5 × le
# round ES, ES ne pouvait pas finir `slow`).
D_STEP_MAX_S=${D_STEP_MAX_S:-14400}
D_REF_TIMEOUT_S=${D_REF_TIMEOUT_S:-5400}

E_ARGS=("$@")
set --
RUN_D_AS_LIB=1
[ -s "$E_DIR/run-d.sh" ] || { printf '[run-e] FAIL: run-d.sh absent de %s (bibliothèque du runner)\n' "$E_DIR" >&2; exit 1; }
# shellcheck source=run-d.sh
. "$E_DIR/run-d.sh"
set -- "${E_ARGS[@]}"
unset E_ARGS

ROLE_TAG=e
RUNNER_TAG=run-e
C_PROTOCOL_ID=e-cache-charged-ref-v1

# ---- réglages de la VM E -------------------------------------------------------
E_T_LOAD_ES_MAX=${E_T_LOAD_ES_MAX:-7200}
# Échelle surch de E (conseil surch pour 1fd9812 : 1792 tient, 1536 dégrade les
# tris par date ×3,5 à ×6) : pivot 1792 d'abord ; tenu → 1536 si le temps le
# permet ; lent ou en échec → 2048 puis 3072 (mode pivot de d_ladder).
LADDER_SURCH=${E_LADDER_SURCH:-3072 2048 1792 1536}
D_SURCH_DOWN_MODE=${E_SURCH_DOWN_MODE:-pivot}
D_PIVOT_MIB=${E_PIVOT_MIB:-1792}
E_SURCH_EST_S=${E_SURCH_EST_S:-3600}
E_REALQ_BUDGET_ES_S=${E_REALQ_BUDGET_ES_S:-1500}
E_REALQ_BUDGET_SURCH_S=${E_REALQ_BUDGET_SURCH_S:-1500}
E_REALQ_EXCLUDE_STATUS=${E_REALQ_EXCLUDE_STATUS:-422}
E_OOB_FILE=${E_OOB_FILE:-$E_DIR/realq-prefix-oob.ndjson}
E_OOB_BUDGET_S=${E_OOB_BUDGET_S:-300}

for arg in "$@"; do
  case "$arg" in
    --local) LOCAL=1; POWEROFF=0 ;;
    --no-poweroff) POWEROFF=0 ;;
    --dry-run) DRY=1; POWEROFF=0; PUSH=0 ;;
    --check-expected) CHECK_EXPECTED=1; POWEROFF=0; PUSH=0 ;;
    --no-push) PUSH=0 ;;
    --phases=*) PHASES=${arg#*=} ;;
    --expect-count=*) EXPECT_COUNT=${arg#*=} ;;
    --corpus=*) CORPUS_ZST=${arg#*=} ;;
    --scale=*) SCALE_LABEL=${arg#*=} ;;
    --idle=*) IDLE_S=${arg#*=} ;;
    --ladder-es-up=*) LADDER_ES_UP=${arg#*=} ;;
    --ladder-es-down=*) LADDER_ES_DOWN=${arg#*=} ;;
    --ladder-surch=*) LADDER_SURCH=${arg#*=} ;;
    --ref-mib=*) D_REF_MIB=${arg#*=} ;;
    --no-realq) REALQ_ON=0 ;;
    --no-s3-probe) S3_PROBE_ON=0 ;;
    -h|--help) sed -n '2,/^set -Eeuo/p' "$0" | grep -v '^set -Eeuo' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'usage : %s [--local] [--no-poweroff] [--dry-run] [--check-expected] [--no-push] [--phases=a,b] [--expect-count=N] [--corpus=<f>] [--scale=<l>] [--idle=S] [--ladder-es-up="…"] [--ladder-es-down="…"] [--ladder-surch="…"] [--ref-mib=N] [--no-realq] [--no-s3-probe]\n' "$0" >&2; exit 2 ;;
  esac
done
for _l in $LADDER_ES_UP $LADDER_ES_DOWN $LADDER_SURCH $D_REF_MIB $E_REALQ_BUDGET_ES_S $E_REALQ_BUDGET_SURCH_S; do
  [[ "$_l" =~ ^[0-9]+$ ]] || { printf '[run-e] valeur non entière : %s\n' "$_l" >&2; exit 2; }
done
unset _l

# ---- requêtes réelles : 422 de côté, redémarrage unique, classe prefix-oob ----
E_REALQ_PREPARED=0
E_OOB_PREPARED=0
e_realq_prepare() {
  if [ "$DRY" = "1" ]; then
    log "DRY requêtes réelles : $(basename "$REALQ_FILE") sans les corps refusés en $E_REALQ_EXCLUDE_STATUS par la production ; classe prefix-oob $(basename "$E_OOB_FILE") (préfixes de date de 1, 2, 3 et 7 caractères, autorisés)"
    return 0
  fi
  mkdir -p "$BENCH_PRIVATE/realq"
  chmod 700 "$BENCH_PRIVATE" "$BENCH_PRIVATE/realq" 2>/dev/null || true
  if [ "$REALQ_ON" = 1 ] && [ -s "$REALQ_FILE" ]; then
    if timeout 600 node "$C/realq.mjs" prepare --requests "$REALQ_FILE" --mapping "$MAPPING" --max "$REALQ_MAX" \
        --exclude-prod-status "$E_REALQ_EXCLUDE_STATUS" \
        --out-plan "$BENCH_PRIVATE/realq/plan.jsonl" --out-summary "$OUT/realq-prep.json" \
        2> "$BENCH_PRIVATE/realq/prepare.log" && [ -s "$BENCH_PRIVATE/realq/plan.jsonl" ]; then
      E_REALQ_PREPARED=1
      log "requêtes réelles : $(jq -r '.planned // "?"' "$OUT/realq-prep.json" 2>/dev/null) planifiée(s), exclues $(jq -c '.excluded // {}' "$OUT/realq-prep.json" 2>/dev/null | tr -d '"')"
    else
      log "requêtes réelles : préparation en échec, rejeu sauté"
    fi
  else
    jq -nc '{schema:"campaign-v1/realq-prep", status:"not_run"}' > "$OUT/realq-prep.json"
  fi
  if [ "$REALQ_ON" = 1 ] && [ -s "$E_OOB_FILE" ]; then
    if timeout 300 node "$C/realq.mjs" prepare --requests "$E_OOB_FILE" --mapping "$MAPPING" --allow-prefix-oob \
        --out-plan "$BENCH_PRIVATE/realq/plan-oob.jsonl" --out-summary "$OUT/realq-oob-prep.json" \
        2> "$BENCH_PRIVATE/realq/prepare-oob.log" && [ -s "$BENCH_PRIVATE/realq/plan-oob.jsonl" ]; then
      E_OOB_PREPARED=1
      log "classe prefix-oob : $(jq -r '.planned // "?"' "$OUT/realq-oob-prep.json" 2>/dev/null) corps synthétiques, longueurs $(jq -c '.prefix_oob_kept // {}' "$OUT/realq-oob-prep.json" 2>/dev/null | tr -d '"')"
    else
      log "classe prefix-oob : préparation en échec"
    fi
  else
    jq -nc '{schema:"campaign-v1/realq-prep", status:"not_run"}' > "$OUT/realq-oob-prep.json"
  fi
  return 0
}

# `e_realq_engine <classe> <moteur> <plan> <budget_s>` : rejeu séquentiel, arrêt
# à la première erreur réseau, UN redémarrage du moteur puis reprise après la
# requête fautive ; écrit E_RQ_FILES (captures) et une ligne de restarts.jsonl.
e_realq_engine() {
  local classe=$1 moteur=$2 plan=$3 budget=$4 p=$BENCH_PRIVATE/realq name url rc=0 rc2=null t0 reste
  local out1 out2 tueur=null tueur2=null oom=null repris=false
  if [ "$moteur" = es ]; then name=$ES_NAME; url=$ES_URL; else name=$SURCH_NAME; url=$SURCH_URL; fi
  out1=$p/$classe-$moteur.jsonl
  out2=$p/$classe-$moteur-2.jsonl
  rm -f "$out1" "$out2" "$out1.meta.json" "$out2.meta.json"
  stop_all_engines
  d_start_service "$moteur"
  [ "$moteur" = surch ] && { c_reopen_check "realq-$classe-surch" "$name"; c_fp_begin "realq-$classe-surch" "$SURCH_VOLUME"; }
  t0=$(date -u +%s)
  timeout $(( budget + 300 )) node "$C/realq.mjs" replay --plan "$plan" --url "$url" --index "$INDEX" --engine "$moteur" \
      --out "$out1" --timeout-ms "$REALQ_TIMEOUT_MS" --budget-s "$budget" --stop-on-network-error \
      2> "$p/replay-$classe-$moteur.log" || rc=$?
  E_RQ_FILES=("$out1")
  if [ "$rc" = 3 ]; then
    tueur=$(jq -c '.killer // null' "$out1.meta.json" 2>/dev/null || echo null)
    oom=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo unknown)
    log "ATTENTION requêtes réelles ($classe) : $moteur tombé sur la requête $(jq -r '.i // "?"' <<<"$tueur") ($(jq -r '.endpoint // "?"' <<<"$tueur")), OOMKilled=$oom — redémarrage unique, reprise après elle"
    d_start_service "$moteur"
    [ "$moteur" = surch ] && c_reopen_check "realq-$classe-surch-restart" "$name"
    reste=$(( budget - ($(date -u +%s) - t0) ))
    if [ "$reste" -gt 60 ]; then
      repris=true
      rc2=0
      timeout $(( reste + 300 )) node "$C/realq.mjs" replay --plan "$plan" --url "$url" --index "$INDEX" --engine "$moteur" \
          --out "$out2" --timeout-ms "$REALQ_TIMEOUT_MS" --budget-s "$reste" --stop-on-network-error \
          --start-after "$(jq -r '.i' <<<"$tueur")" 2> "$p/replay-$classe-$moteur-2.log" || rc2=$?
      E_RQ_FILES+=("$out2")
      if [ "$rc2" = 3 ]; then
        tueur2=$(jq -c '.killer // null' "$out2.meta.json" 2>/dev/null || echo null)
        log "ATTENTION requêtes réelles ($classe) : $moteur tombé une seconde fois (requête $(jq -r '.i // "?"' <<<"$tueur2")) — plus de redémarrage, reste non joué"
      fi
    fi
  elif [ "$rc" != 0 ]; then
    log "requêtes réelles ($classe) $moteur : sortie $rc"
  fi
  [ "$moteur" = surch ] && c_fp_end "realq-$classe-surch" "$SURCH_VOLUME"
  [ -s "$out1.meta.json" ] && cp "$out1.meta.json" "$OUT/realq-$classe-$moteur-meta.json"
  [ -s "$out2.meta.json" ] && cp "$out2.meta.json" "$OUT/realq-$classe-$moteur-2-meta.json"
  # Forme de la requête fautive seulement (squelette sans valeur, realq.mjs).
  jq -nc --arg classe "$classe" --arg moteur "$moteur" --argjson rc "$rc" --argjson rc2 "$rc2" --argjson tueur "${tueur:-null}" \
    --argjson tueur2 "${tueur2:-null}" --arg oom "$oom" --argjson repris "$repris" \
    '{class:$classe, engine:$moteur, rc:$rc, stopped_by_network_error:($rc == 3), killer:$tueur, oom_killed:(if $oom == "null" then null else ($oom == "true") end),
      restarted:($rc == 3), resumed:$repris, resume_rc:$rc2, second_killer:$tueur2}' >> "$OUT/realq-restarts.jsonl"
  stop_all_engines
}

e_realq() {
  phase realq
  if [ "$DRY" = "1" ]; then
    log "DRY requêtes réelles : ES ($E_REALQ_BUDGET_ES_S s) puis surch ($E_REALQ_BUDGET_SURCH_S s), un redémarrage à la première erreur réseau ; classe prefix-oob ($E_OOB_BUDGET_S s par moteur) ; écarts à ex aequo près, valeurs dans $BENCH_PRIVATE"
    return 0
  fi
  : > "$OUT/realq-restarts.jsonl"
  local p=$BENCH_PRIVATE/realq
  local -a es_files=() surch_files=()
  if [ "$E_REALQ_PREPARED" = 1 ]; then
    e_realq_engine main es "$p/plan.jsonl" "$E_REALQ_BUDGET_ES_S"; es_files=("${E_RQ_FILES[@]}")
    e_realq_engine main surch "$p/plan.jsonl" "$E_REALQ_BUDGET_SURCH_S"; surch_files=("${E_RQ_FILES[@]}")
    local -a args=()
    local f
    for f in "${es_files[@]}"; do [ -s "$f" ] && args+=(--es "$f"); done
    for f in "${surch_files[@]}"; do [ -s "$f" ] && args+=(--surch "$f"); done
    timeout 600 node "$C/realq.mjs" diff --plan "$p/plan.jsonl" "${args[@]}" \
        --out-private "$p/details.jsonl" --out-summary "$OUT/realq-summary.json" 2> "$p/diff.log" \
      || log "requêtes réelles : écarts non calculés"
    log "requêtes réelles : $(jq -c '.coverage // {}' "$OUT/realq-summary.json" 2>/dev/null | tr -d '"')"
  else
    jq -nc '{schema:"campaign-v1/realq-summary", status:"not_run"}' > "$OUT/realq-summary.json"
  fi
  if [ "$E_OOB_PREPARED" = 1 ]; then
    e_realq_engine oob es "$p/plan-oob.jsonl" "$E_OOB_BUDGET_S"; es_files=("${E_RQ_FILES[@]}")
    e_realq_engine oob surch "$p/plan-oob.jsonl" "$E_OOB_BUDGET_S"; surch_files=("${E_RQ_FILES[@]}")
    local -a args2=()
    for f in "${es_files[@]}"; do [ -s "$f" ] && args2+=(--es "$f"); done
    for f in "${surch_files[@]}"; do [ -s "$f" ] && args2+=(--surch "$f"); done
    timeout 300 node "$C/realq.mjs" diff --plan "$p/plan-oob.jsonl" "${args2[@]}" \
        --out-private "$p/details-oob.jsonl" --out-summary "$OUT/realq-oob-summary.json" 2> "$p/diff-oob.log" \
      || log "classe prefix-oob : écarts non calculés"
    log "classe prefix-oob : $(jq -c '.classes.unweighted // {} | with_entries(select(.value > 0))' "$OUT/realq-oob-summary.json" 2>/dev/null | tr -d '"')"
  else
    jq -nc '{schema:"campaign-v1/realq-summary", status:"not_run"}' > "$OUT/realq-oob-summary.json"
  fi
  jq -s '{schema:"campaign-v1/realq-restarts", runs:., restarts:([.[] | select(.restarted)] | length),
          rule:"sequential replay; on the first network error the engine is restarted once and the replay resumes after the killing request; only its value-free shape is recorded"}' \
    "$OUT/realq-restarts.jsonl" > "$OUT/realq-restarts.json" 2>/dev/null || true
  rm -f "$OUT/realq-restarts.jsonl"
}

# ---- P3 : référence ES d'abord, puis jambe jugée, puis échelle ----------------
e_es() {
  local reserve=$1 tmo plaf=0 r
  : > "$OUT/squeeze-es.jsonl"
  D_PREREF_STATUS_es=deadline
  D_PREREF_ROUND_es=
  if d_budget "$reserve" 0; then
    tmo=$D_REF_TIMEOUT_S
    if [ $(( D_LEFT - T_READY - 60 )) -lt "$tmo" ]; then tmo=$(( D_LEFT - T_READY - 60 )); plaf=1; fi
    d_step es "$D_REF_CAP" "$tmo" "$plaf" reference
    D_PREREF_STATUS_es=$D_STEP_STATUS
    D_PREREF_ROUND_es=$D_STEP_ROUND_S
  else
    log "es : échéance trop proche pour la référence (${D_LEFT}s après réserve)"
  fi
  # La jambe au cap de service ne dépasse pas 2,5 × la référence (+ marge) : au-delà
  # elle est lente de toute façon (statut slow, jugé contre la référence).
  local tload=$E_T_LOAD_ES_MAX
  if [ "$D_PREREF_STATUS_es" = pass ] && [[ "${D_PREREF_ROUND_es:-}" =~ ^[0-9]+$ ]]; then
    r=$(( D_PREREF_ROUND_es * D_SLOW_FACTOR_PCT / 100 + 300 ))
    [ "$r" -lt "$tload" ] && tload=$r
  fi
  phase es-load
  ROUNDS=$D_ROUNDS_ES T_LOAD=$tload c_service_leg es
  d_ladder es "$LADDER_ES_UP" "$LADDER_ES_DOWN" "$D_ES_DOWN_MODE" "$reserve"
  stop_all_engines
}

e_write_plan() {
  jq -nc --arg up "$LADDER_ES_UP" --arg down "$LADDER_ES_DOWN" --arg surch "$LADDER_SURCH" --argjson ref "$D_REF_CAP" \
    --argjson f "$D_SLOW_FACTOR_PCT" --argjson stepmax "$D_STEP_MAX_S" \
    --argjson deadline "$(( RUN_DEADLINE_EPOCH - $(date -u +%s) ))" --arg image "$SURCH_IMAGE" --arg snap "$SNAP_SOURCE_PATH" \
    --argjson esq "$E_REALQ_BUDGET_ES_S" --argjson suq "$E_REALQ_BUDGET_SURCH_S" --arg excl "$E_REALQ_EXCLUDE_STATUS" \
    '{plan:{role:"e", image:$image, surch_source:("restore " + $snap),
      order:["s3-probe","surch-restore","ingest","idle","realq","ref-es","es-load","es-ladder","surch-load","surch-ladder","parity","restored-parity","agg-sonde","pack"],
      ladder_es_up:($up | split(" ") | map(select(length > 0) | tonumber)), ladder_es_down:($down | split(" ") | map(select(length > 0) | tonumber)),
      ladder_surch:($surch | split(" ") | map(select(length > 0) | tonumber)), reference_cap_mib:$ref, slow_factor_pct:$f, step_max_s:$stepmax,
      realq_budget_s:{es:$esq, surch:$suq}, realq_exclude_prod_status:$excl, runner_deadline_s:$deadline}}' >> "$OUT/dry-run.txt"
}

e_ingest() {
  phase ingest
  if [ "$DRY" = "1" ]; then
    log "DRY ingestion ES seule ($CONCURRENCY × $DOCS) ; surch restauré (repli : ingestion surch)"
  else
    start_es
    ingest_engine es "$ES_URL"
    record_count es avant "$ES_URL" "$INDEX"
    stop_engine "$ES_NAME"
    if [ "$D_SURCH_SOURCE" != restore ]; then
      start_surch "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH"
      c_index_state ingest "$SURCH_NAME" fresh
      ingest_engine surch "$SURCH_URL"
      record_count surch avant "$SURCH_URL" "$INDEX"
      stop_engine "$SURCH_NAME"
    fi
  fi
}

# Recette (run-e.test.sh) et VM G : fonctions chargées, aucun piège ni déroulé.
if [ "${RUN_E_AS_LIB:-0}" = 1 ]; then
  return 0
fi

PACK_RC=0
FINALIZED=0
trap 'on_error $LINENO' ERR
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap on_exit EXIT

if [ "$CHECK_EXPECTED" = "1" ]; then
  n=$(missing_expected)
  log "fichiers attendus manquants : $n (liste $EXPECTED_FILES)"
  if [ "$n" = "0" ]; then exit 0; fi
  exit 1
fi

preflight
c_preflight
if [ "$DRY" != "1" ]; then
  [ -s "$C/realq.mjs" ] || die "realq.mjs absent de $C (requêtes réelles)"
  [ -s "$C/s3probe.mjs" ] || die "s3probe.mjs absent de $C (sonde S3)"
  [ -s "$E_OOB_FILE" ] || log "classe prefix-oob absente ($E_OOB_FILE) : sautée"
fi
load_s3
write_surch_env
network_up
start_sampler
prepare_load
prepare_driver
c_corpus_guard
e_realq_prepare
D_REF_CAP=$(d_ref_cap)
[ "$DRY" = "1" ] && e_write_plan
D_TAIL_RESERVE_S=$(( D_PACK_RESERVE_S + D_PARITY_EST_S + D_RPARITY_EST_S + D_AGG_SONDE_EST_S ))
log "budgets : échéance runner $(( (RUN_DEADLINE_EPOCH - T0_EPOCH) / 60 )) min (RUN_MAX_S=${RUN_MAX_S}s moins ${C_BOOT_MARGIN_S}s de boot), réserve de fin ${D_TAIL_RESERVE_S}s, cap de référence ${D_REF_CAP} MiB, palier max ${D_STEP_MAX_S}s"

if phase_enabled s3-probe; then d_s3_probe; fi
if phase_enabled surch-restore; then d_surch_restore; fi

if phase_enabled ingest; then e_ingest; fi

if phase_enabled idle; then
  phase idle
  log "repos ${IDLE_S}s avant les mesures"
  [ "$DRY" = "1" ] || sleep "$IDLE_S"
fi

# --- requêtes réelles AVANT les échelles : un surch tombé ne prive rien d'autre
if phase_enabled realq; then e_realq; fi

# --- ES : référence d'abord, jambe jugée contre elle, échelle --------------------
if phase_enabled es-load; then
  if [ "$DRY" = "1" ]; then
    phase "ref-es-$D_REF_CAP"
    phase es-load
    log "DRY ES : référence ${D_REF_CAP} MiB d'abord, jambe 4608 MiB jugée contre elle (≤ 2,5 × référence), montée [$LADDER_ES_UP] si lente, sinon descente [$LADDER_ES_DOWN]"
    for _mib in $LADDER_ES_UP $LADDER_ES_DOWN; do phase "squeeze-es-$_mib"; done
  else
    e_es $(( D_TAIL_RESERVE_S + E_SURCH_EST_S ))
  fi
fi

# --- surch : jambe, référence, échelle (bas de grille d'abord) ------------------
if phase_enabled surch-load; then
  phase surch-load
  if [ "$DRY" = "1" ]; then
    log "DRY surch : jambe 4608 MiB, référence ${D_REF_CAP} MiB, échelle [$LADDER_SURCH] ($D_SURCH_DOWN_MODE)"
    phase "ref-surch-$D_REF_CAP"
    for _mib in $LADDER_SURCH; do phase "squeeze-surch-$_mib"; done
  else
    ROUNDS=$D_ROUNDS_SURCH T_LOAD=$D_T_LOAD_SURCH c_service_leg surch
    d_ladder surch "$LADDER_ES_UP" "$LADDER_SURCH" "$D_SURCH_DOWN_MODE" "$D_TAIL_RESERVE_S"
    stop_all_engines
  fi
fi

# --- fin : parité (index restauré), parité restaurée, sonde d'agrégat ----------
if phase_enabled parity; then
  phase parity
  if [ "$DRY" = "1" ]; then
    log "DRY oracle + témoins + piles externes + replay --local (agrégats bornés) + isolation d'alias"
  else
    d_start_service es
    d_start_service surch
    c_reopen_check parity-surch "$SURCH_NAME"
    c_index_state parity "$SURCH_NAME" "$([ "$D_SURCH_SOURCE" = restore ] && echo restored || echo reopened)"
    c_fp_begin parity "$SURCH_VOLUME"
    parity_full_run
    c_fp_end parity "$SURCH_VOLUME"
  fi
fi
if phase_enabled restored-parity; then
  phase restored-parity
  if [ "$DRY" = "1" ]; then
    log "DRY restored-parity : replay --api --temoins sur l'index restauré, compare.mjs contre es-1"
  elif [ "$D_SURCH_SOURCE" != restore ]; then
    log "parité restaurée sautée : surch réingéré (repli), aucun index restauré"
  else
    [ "$(docker inspect -f '{{.State.Running}}' "$SURCH_NAME" 2>/dev/null || echo absent)" = true ] || d_start_service surch
    c_index_state restored-parity "$SURCH_NAME" restored
    c_fp_begin restored-parity "$SURCH_VOLUME"
    restored_parity_run
    c_fp_end restored-parity "$SURCH_VOLUME"
    if [ -s "$OUT/load-surch.json" ]; then
      jq '. + {restored_index_alias:{of:"load-surch.json", note:"run E: the surch service-cap leg ran on the index restored from the run C snapshot"}}' "$OUT/load-surch.json" > "$OUT/load-surch-restored.json" 2>/dev/null || true
      jq '. + {restored_index_alias:{of:"load-surch-rounds.json"}}' "$OUT/load-surch-rounds.json" > "$OUT/load-surch-restored-rounds.json" 2>/dev/null || true
    fi
  fi
fi
if [ "$DRY" != "1" ]; then stop_all_engines; fi
if phase_enabled agg-sonde; then d_agg_sonde; fi

stop_sampler
finalize DONE
exit "$PACK_RC"
