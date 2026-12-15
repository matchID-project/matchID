#!/usr/bin/env bash
# run-d.sh — runner de la VM D (campaign v1) : seconde VM de confirmation
# payante, même image surch que C (508ff2a, digest et env du manifeste), même VM
# (BASIC3-X4C-16G, 1 CPU et 4608 MiB par moteur au cap de service), ~5 h.
# Référence : tmp/studies/es-to-rust/campaign-v1/run-d-readme.md (anglais).
#
# Ce script source run-c.sh (RUN_C_AS_LIB=1), qui source run-b.sh : protocole de
# cache de C (moteurs arrêtés, drop_caches, conteneur neuf à chaque palier),
# gardes du bundle 19 (corpus, réouverture, lecture seule), mêmes corpus et
# pilote. Ce qui change par rapport à C (analysis-c, verdict-c) :
#   - surch n'est PAS réingéré : l'index vient du snapshot de C
#     (snap/c-20261209T030836Z-c, dépôt en LECTURE SEULE, liste S3 vérifiée
#     avant) ; ES ingère seul (28,9 M, ~36 min). Liste différente = repli :
#     ingestion surch, signalé (snap-source.json) ;
#   - P3 « besoin contre besoin » avec une règle de lenteur sur RÉFÉRENCE : un
#     palier est `slow` si son round dépasse F × (round de référence du moteur),
#     référence = round le plus court mesuré au cap de service ou au cap de
#     référence D_REF_MIB (mêmes règles pour ES et surch). Si le cap de service
#     est lent, l'échelle MONTE (ES : 6144, 8192) ; sinon elle descend (ES
#     séquentiel 4096 → 512, surch bas de grille d'abord 1536, puis dichotomie
#     1792/2048/3072). Les échelles passent AVANT la parité, chaque palier est
#     borné (D_STEP_MAX_S, échéance) ;
#   - jambes de charge d'un round (ES ~35 min à 4608 sur C), plafond par moteur ;
#   - analysis-c F1 (témoins dans la parité restaurée, run-b.sh) et F3 :
#     agg_post_sex_lastname (pagination composite épuisée par le backend, des
#     heures à 28,9 M) sort de la parité, remplacé par des agrégats bornés ; il
#     n'est plus qu'une sonde plafonnée (agg-sonde, hors contrat) ;
#   - rejeu de REQUÊTES RÉELLES (realq.mjs) contre ES puis surch, captures et
#     écarts classés à ex aequo près ; les valeurs (noms saisis) restent dans
#     $BENCH_PRIVATE, archivées à part (results/d/private/), jamais dans l'archive
#     des preuves ni dans un journal ;
#   - sonde de débit S3 (s3probe.mjs : GET par plages, 1/4/8/16 flux) et
#     restauration de C (99,6 s) comme référence de démarrage à froid.
#
#   s3-probe        débit S3 par plages (objet corpus 2,09 Go)
#   surch-restore   liste S3 du snapshot de C, restauration (lecture seule)
#   ingest          ES seul (bulk.mjs 30 × 500) ; surch seulement en repli
#   idle            repos
#   surch-load      jambe au cap de service, référence, échelle surch
#   es-load         jambe au cap de service, référence, échelle ES
#   parity          oracle + témoins + piles backend + replay --local (index restauré)
#   restored-parity replay --api --temoins sur l'index restauré + compare.mjs
#   agg-sonde       agrégat sexe × nom NON borné (hors parité) : 300 s par moteur,
#                   pages reçues et ms par page, piles backend éteintes ensuite
#   realq           requêtes réelles : ES seul, puis surch seul, puis écarts
#   pack            preuves, archive publique, archive privée, poussée results/d
#
#   ./run-d.sh --dry-run | --check-expected | --local | --no-poweroff | --no-push
#   ./run-d.sh --phases=a,b --expect-count=N --corpus=<f> --scale=<l> --idle=S
#   ./run-d.sh --ladder-es-up="6144 8192" --ladder-es-down="4096 …" --ladder-surch="3072 …"
#   ./run-d.sh --ref-mib=N --rounds-es=N --rounds-surch=N --no-realq --no-s3-probe
#
# Aucun `.env` n'est lu, aucun secret n'est affiché (règles de run-b.sh).
set -Eeuo pipefail
export LC_ALL=C
export HOME=${HOME:-/root}

IN=${BENCH_IN:-/srv/bench/in}
OUT=${BENCH_OUT:-/srv/bench/out}
RUN=${BENCH_RUN:-/srv/bench/run}
[ -s "$RUN/bench.env" ] && . "$RUN/bench.env"
D_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

# ---- valeurs du rôle d, posées AVANT les bibliothèques (`${X:-…}`) ------------
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-d}
# Snapshot surch de la VM C (image 508ff2a, 28 917 511 docs) : relu, JAMAIS
# réécrit. Liste figée le 2026-12-09 (s5cmd ls -e, « clé taille etag » triée).
SNAP_SOURCE_PATH=${SNAP_SOURCE_PATH:-snap/c-20261209T030836Z-c}
SNAP_SOURCE_NAME=${SNAP_SOURCE_NAME:-snap-20261209T030836Z-c}
SNAP_SOURCE_OBJECTS=${SNAP_SOURCE_OBJECTS:-33}
SNAP_SOURCE_BYTES=${SNAP_SOURCE_BYTES:-9614886423}
SNAP_SOURCE_LISTING_SHA256=${SNAP_SOURCE_LISTING_SHA256:-91aba7a71747b79673df520f664bbe30eddea2e1c647c61d1da18f78fec3dceb}
# Référence de démarrage à froid : restauration de C (restore-timing.json).
D_COLD_REF_RESTORE_S=${D_COLD_REF_RESTORE_S:-99.6}
# Le dépôt de restauration pointe le snapshot de C (s3_repo_body lit ces deux
# variables) ; aucun snapshot n'est pris sur la VM D.
S3_SNAP_PATH=$SNAP_SOURCE_PATH
SNAP_NAME=$SNAP_SOURCE_NAME
EXPECTED_FILES=${EXPECTED_FILES:-$D_DIR/expected-files-d.txt}
RUN_MAX_S=${RUN_MAX_S:-18900}

D_ARGS=("$@")
set --
RUN_C_AS_LIB=1
[ -s "$D_DIR/run-c.sh" ] || { printf '[run-d] FAIL: run-c.sh absent de %s (bibliothèque du runner)\n' "$D_DIR" >&2; exit 1; }
# shellcheck source=run-c.sh
. "$D_DIR/run-c.sh"
set -- "${D_ARGS[@]}"
unset D_ARGS

ROLE_TAG=d
RUNNER_TAG=run-d
C_PROTOCOL_ID=d-cache-charged-ref-v1
# L'index surch EST l'index restauré : un seul conteneur, un seul volume.
RESTORED_NAME=$SURCH_NAME
RESTORED_VOLUME=$SURCH_VOLUME
RESTORED_PORT=$SURCH_PORT
RESTORED_URL=$SURCH_URL
RESTORED=$INDEX

# ---- réglages de la VM D -------------------------------------------------------
D_ROUNDS_ES=${D_ROUNDS_ES:-1}
D_ROUNDS_SURCH=${D_ROUNDS_SURCH:-1}
# Plafond d'une jambe de charge (un round) : ES ~35 min par round à 4608 sur C.
D_T_LOAD_ES=${D_T_LOAD_ES:-3600}
D_T_LOAD_SURCH=${D_T_LOAD_SURCH:-1800}
LADDER_ES_UP=${LADDER_ES_UP:-6144 8192}
LADDER_ES_DOWN=${LADDER_ES_DOWN:-4096 3584 3072 2560 2048 1536 1024 512}
# run-c.sh a déjà posé LADDER_SURCH (grille de C) : la grille de D la remplace.
LADDER_SURCH=${D_LADDER_SURCH:-3072 2048 1792 1536}
D_ES_DOWN_MODE=${D_ES_DOWN_MODE:-sequential}
D_SURCH_DOWN_MODE=${D_SURCH_DOWN_MODE:-bottom-first}
# Mode « pivot » (run-e) : le palier pivot d abord, puis dessous s il tient, dessus sinon.
D_PIVOT_MIB=${D_PIVOT_MIB:-1792}
# Cap de référence (même pour les deux moteurs) : le moteur y tourne sans
# manque de mémoire ; il doit tenir dans la VM avec les autres moteurs arrêtés.
D_REF_MIB=${D_REF_MIB:-10240}
D_HOST_RESERVE_MIB=${D_HOST_RESERVE_MIB:-4096}
D_REF_TIMEOUT_S=${D_REF_TIMEOUT_S:-3600}
# Règle de lenteur : palier `slow` si son round dépasse F % du round de référence.
D_SLOW_FACTOR_PCT=${D_SLOW_FACTOR_PCT:-250}
# Borne absolue d'un palier : au-delà, le palier n'a rien prouvé (`deadline`).
D_STEP_MAX_S=${D_STEP_MAX_S:-3600}
# Réserves de la fin de course (après les échelles).
D_PACK_RESERVE_S=${D_PACK_RESERVE_S:-1800}
D_PARITY_EST_S=${D_PARITY_EST_S:-1800}
D_RPARITY_EST_S=${D_RPARITY_EST_S:-900}
# Ce que l'échelle surch laisse au volet ES (jambe plafonnée + référence).
D_ES_REF_EST_S=${D_ES_REF_EST_S:-1800}
# Requêtes réelles : fichier privé du bundle, plafond, délais.
REALQ_ON=${REALQ_ON:-1}
REALQ_FILE=${REALQ_FILE:-$IN/private/realq/es-requests.ndjson}
REALQ_MAX=${REALQ_MAX:-20000}
REALQ_TIMEOUT_MS=${REALQ_TIMEOUT_MS:-30000}
REALQ_BUDGET_S=${REALQ_BUDGET_S:-600}
BENCH_PRIVATE=${BENCH_PRIVATE:-$(dirname "$OUT")/private}
# Sonde S3.
S3_PROBE_ON=${S3_PROBE_ON:-1}
S3_PROBE_KEY=${S3_PROBE_KEY:-${CORPUS_KEY:-campaign-v1/corpus/deces-28M.ndjson.zst}}
S3_PROBE_STREAMS=${S3_PROBE_STREAMS:-1,4,8,16}
# Sonde de l'agrégat non borné : plafond par moteur (replay.mjs --sonde-agg).
D_AGG_SONDE_CAP_MS=${D_AGG_SONDE_CAP_MS:-300000}
D_AGG_SONDE_EST_S=${D_AGG_SONDE_EST_S:-960}
# Parité : marge sur les 45 min de C (24 min mesurées).
T_PARITY=${D_T_PARITY:-3600}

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
    --rounds-es=*) D_ROUNDS_ES=${arg#*=} ;;
    --rounds-surch=*) D_ROUNDS_SURCH=${arg#*=} ;;
    --no-realq) REALQ_ON=0 ;;
    --no-s3-probe) S3_PROBE_ON=0 ;;
    -h|--help) sed -n '2,/^set -Eeuo/p' "$0" | grep -v '^set -Eeuo' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'usage : %s [--local] [--no-poweroff] [--dry-run] [--check-expected] [--no-push] [--phases=a,b] [--expect-count=N] [--corpus=<f>] [--scale=<l>] [--idle=S] [--ladder-es-up="…"] [--ladder-es-down="…"] [--ladder-surch="…"] [--ref-mib=N] [--rounds-es=N] [--rounds-surch=N] [--no-realq] [--no-s3-probe]\n' "$0" >&2; exit 2 ;;
  esac
done
for _l in $LADDER_ES_UP $LADDER_ES_DOWN $LADDER_SURCH $D_REF_MIB $D_ROUNDS_ES $D_ROUNDS_SURCH $D_SLOW_FACTOR_PCT; do
  [[ "$_l" =~ ^[0-9]+$ ]] || { printf '[run-d] valeur non entière : %s\n' "$_l" >&2; exit 2; }
done
unset _l
for _m in "$D_ES_DOWN_MODE" "$D_SURCH_DOWN_MODE"; do
  case "$_m" in sequential|bottom-first|pivot) ;; *) printf '[run-d] mode de descente inconnu : %s (sequential, bottom-first, pivot)\n' "$_m" >&2; exit 2 ;; esac
done
unset _m

# ---- cap de référence : il doit tenir dans la VM -------------------------------
# MemTotal moins la réserve de l'hôte (dockerd, pilote, sampler) ; un cap trop
# haut est ramené au plus haut palier montant qui tient, jamais sous le cap de
# service.
d_ref_cap() {
  local total_kib max cap svc=${MEM_ENGINE%m} v
  total_kib=$(awk '$1 == "MemTotal:" {print $2}' /proc/meminfo 2>/dev/null || echo 0)
  [[ "$total_kib" =~ ^[0-9]+$ ]] || total_kib=0
  max=$(( total_kib / 1024 - D_HOST_RESERVE_MIB ))
  cap=$D_REF_MIB
  if [ "$total_kib" -gt 0 ] && [ "$cap" -gt "$max" ]; then
    cap=$svc
    for v in $(printf '%s\n' $LADDER_ES_UP | sort -n); do [ "$v" -le "$max" ] && cap=$v; done
    log "cap de référence ramené de $D_REF_MIB à $cap MiB (MemTotal $(( total_kib / 1024 )) MiB, réserve hôte $D_HOST_RESERVE_MIB MiB)"
  fi
  printf '%s\n' "$cap"
}

# ---- (1) sonde de débit S3 ---------------------------------------------------
d_s3_probe() {
  phase s3-probe
  if [ "$DRY" = "1" ]; then log "DRY sonde S3 : GET par plages de s3://…/$S3_PROBE_KEY, flux $S3_PROBE_STREAMS, référence de démarrage à froid ${D_COLD_REF_RESTORE_S}s (C)"; return 0; fi
  if [ "$S3_PROBE_ON" != 1 ] || [ "$S3_ON" != 1 ]; then
    log "sonde S3 sautée (désactivée ou S3 absent)"
    jq -nc '{schema:"campaign-v1/s3-probe", status:"not_run"}' > "$OUT/s3-probe.json"
    return 0
  fi
  local rc=0
  timeout 1800 node "$C/s3probe.mjs" --endpoint "$S3_ENDPOINT" --bucket "$S3_BUCKET" --region "$S3_REGION" \
      --key "$S3_PROBE_KEY" --streams "$S3_PROBE_STREAMS" --timeout-s 300 --out "$OUT/s3-probe.json" \
      --ref-restore-s "$D_COLD_REF_RESTORE_S" --ref-snapshot-bytes "$SNAP_SOURCE_BYTES" \
      --ref-source "run C restore-timing.json ($SNAP_SOURCE_PATH, ${SNAP_SOURCE_OBJECTS} objects)" >&2 || rc=$?
  log "sonde S3 : sortie $rc, meilleur agrégat $(jq -r '.best_aggregate_mb_s // "?"' "$OUT/s3-probe.json" 2>/dev/null) Mo/s ($(jq -r '.best_streams // "?"' "$OUT/s3-probe.json" 2>/dev/null) flux)"
  return 0
}

# ---- (2) snapshot de C : liste vérifiée, restauration en lecture seule --------
# `d_snap_listing <fichier>` : « clé taille etag » triés du préfixe source.
d_snap_listing() {
  local f=$1 s5
  s5=$(command -v s5cmd || true)
  [ -n "$s5" ] || return 1
  timeout 300 "$s5" --endpoint-url "$S3_ENDPOINT" ls -e "s3://$S3_BUCKET/$SNAP_SOURCE_PATH/*" 2>/dev/null \
    | awk 'NF >= 4 {print $NF" "$(NF-1)" "$(NF-2)}' | sort > "$f.part" && [ -s "$f.part" ] && mv "$f.part" "$f" && return 0
  rm -f "$f.part"
  return 1
}

D_SURCH_SOURCE=restore
d_snap_check() {
  # rend 0 si la liste du préfixe source est celle figée dans ce script.
  local when=$1 f=$RUN/snap-source.$1.txt objects=null bytes=null sha=null ok=false
  if d_snap_listing "$f"; then
    objects=$(wc -l < "$f"); bytes=$(awk '{s += $2} END {printf "%d", s}' "$f"); sha=$(sha256sum "$f" | cut -d' ' -f1)
    if [ "$objects" = "$SNAP_SOURCE_OBJECTS" ] && [ "$bytes" = "$SNAP_SOURCE_BYTES" ] && [ "$sha" = "$SNAP_SOURCE_LISTING_SHA256" ]; then ok=true; fi
  fi
  jq -nc --arg when "$when" --arg t "$(date -u +%FT%TZ)" --argjson objects "${objects:-null}" --argjson bytes "${bytes:-null}" \
    --arg sha "${sha:-}" --argjson ok "$ok" \
    '{when:$when, t:$t, objects:$objects, bytes:$bytes, listing_sha256:(if $sha == "" or $sha == "null" then null else $sha end), matches_pinned:$ok}' \
    >> "$RUN/snap-source.jsonl"
  [ "$ok" = true ]
}

d_write_snap_source() {
  local checks='[]'
  [ -s "$RUN/snap-source.jsonl" ] && checks=$(jq -sc '.' "$RUN/snap-source.jsonl" 2>/dev/null || echo '[]')
  jq -n --arg path "$SNAP_SOURCE_PATH" --arg name "$SNAP_SOURCE_NAME" --argjson objects "$SNAP_SOURCE_OBJECTS" \
    --argjson bytes "$SNAP_SOURCE_BYTES" --arg sha "$SNAP_SOURCE_LISTING_SHA256" --arg source "$D_SURCH_SOURCE" \
    --argjson checks "$checks" --argjson ref "$D_COLD_REF_RESTORE_S" \
    '{schema:"campaign-v1/snap-source", path:$path, snapshot:$name,
      pinned:{objects:$objects, bytes:$bytes, listing_sha256:$sha, listing:"s5cmd ls -e, \"key size etag\" sorted"},
      repository:{readonly:true, note:"registered read-only on the restored container; run D never snapshots"},
      checks:$checks,
      surch_source:$source,
      intact_before:([$checks[] | select(.when == "before")] | if length == 0 then null else .[0].matches_pinned end),
      unchanged_after:([$checks[] | select(.when == "after")] | if length == 0 then null else .[0].matches_pinned end),
      cold_start_reference:{restore_wall_s:$ref, source:"run C restore-timing.json"},
      status:(if $source != "restore" then "fallback_ingest"
              elif ([$checks[] | select(.when == "after")] | length > 0 and .[0].matches_pinned == false) then "flagged"
              else "ok" end)}' > "$OUT/snap-source.json" 2>/dev/null || log "snap-source.json non écrit"
}

d_surch_restore() {
  phase surch-restore
  if [ "$DRY" = "1" ]; then
    log "DRY restauration de surch depuis s3://…/$SNAP_SOURCE_PATH ($SNAP_SOURCE_NAME, ${SNAP_SOURCE_OBJECTS} objets, dépôt en lecture seule) vers $SURCH_NAME ; liste différente = repli ingestion"
    return 0
  fi
  : > "$RUN/snap-source.jsonl"
  if [ "$S3_ON" = 1 ] && d_snap_check before; then
    log "snapshot de C intact ($SNAP_SOURCE_OBJECTS objets, $SNAP_SOURCE_BYTES octets, liste $SNAP_SOURCE_LISTING_SHA256) : restauration"
    restore_surch
    c_index_state surch-restore "$SURCH_NAME" restored
    c_reopen_check surch-restored "$SURCH_NAME"
    d_snap_check after || log "ATTENTION la liste du snapshot de C a changé après la restauration (snap-source.json) — signalé"
    stop_engine "$SURCH_NAME"
  else
    D_SURCH_SOURCE=ingest
    log "ATTENTION snapshot de C absent, incomplet ou S3 désactivé : repli, ingestion surch (C4 sans restauration)"
  fi
  d_write_snap_source
}

# ---- (3) paliers à référence ------------------------------------------------
# `d_step <moteur> <MiB> <délai_s> <plafonné> <from>` : comme c_squeeze_step
# (moteurs arrêtés, cache vidé, conteneur neuf, _count, charge complète d'un
# round), plus la durée du SEUL round du pilote (D_STEP_ROUND_S), qui se compare
# à la référence. Rend D_STEP_STATUS.
d_step() {
  local moteur=$1 mib=$2 tmo=$3 plafonne=${4:-0} from=${5:-squeeze} name url status=fail erreurs=null oom=false count_now=null before=null after=null rc2 start_s wall t0 round_s=null label
  if [ "$moteur" = es ]; then name=$ES_NAME; url=$ES_URL; else name=$SURCH_NAME; url=$SURCH_URL; fi
  if [ "$from" = reference ]; then label="ref-$moteur-$mib"; else label="squeeze-$moteur-$mib"; fi
  phase "$label"
  transition_begin squeeze "$name" "$label"
  start_s=$(date -u +%s)
  SQUEEZE_RESTARTED=1
  c_cold_start "$moteur" "$mib" "$label"
  if [ "$C_READY" = 0 ]; then
    [ "$moteur" = surch ] && c_index_state "$label" "$name" restored
    count_now=$(count_of "$url" "$INDEX")
    if ! [[ "$count_now" =~ ^[0-9]+$ ]] || [ "$count_now" != "$EXPECT_COUNT" ]; then
      status=invalid
      log "$label : _count=${count_now} après redémarrage (attendu $EXPECT_COUNT) : palier invalide"
    else
      [ "$moteur" = surch ] && c_fp_begin "$label" "$SURCH_VOLUME"
      before=$(cgroup_mem "$name")
      rc2=0
      t0=$(date -u +%s)
      PASS_PROBE=$moteur CACHE_ON_ROUND=0 timeout "$tmo" tsx "$DRIVER" \
          --url "$url" --replay "$LOAD" --index "$INDEX" --out "$OUT/$label.json" \
          --concurrency "$LOAD_CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds 1 \
          > "$OUT/run/$label.log" 2>&1 || rc2=$?
      round_s=$(( $(date -u +%s) - t0 ))
      after=$(cgroup_mem "$name")
      erreurs=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$OUT/$label.json" 2>/dev/null || echo null)
      [ -n "$erreurs" ] || erreurs=null
      oom=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo unknown)
      [ "$moteur" = surch ] && c_fp_end "$label" "$SURCH_VOLUME"
      if [ "$rc2" = 124 ] || { [ "$rc2" = 137 ] && [ "$oom" != "true" ]; }; then
        if [ "$plafonne" = 1 ]; then status=deadline; else status=slow; fi
      elif [ "$rc2" = 0 ] && [ "$erreurs" = "0" ] && [ "$oom" != "true" ]; then
        status=pass
      else
        status=fail
      fi
    fi
  else
    oom=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo unknown)
    [ "$C_READY" = 2 ] && oom=true
    log "$label : le moteur ne démarre pas (état $C_READY, OOMKilled=$oom)"
  fi
  wall=$(( $(date -u +%s) - start_s ))
  jq -nc --argjson cap "$mib" --argjson heap "$(( mib / 2 ))" --arg status "$status" \
    --argjson errors "$(printf '%s' "${erreurs:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
    --arg oom "$oom" --argjson wall "$wall" --argjson timeout "$tmo" --argjson round "${round_s:-null}" \
    --argjson count "$(printf '%s' "${count_now:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
    --argjson expected "$EXPECT_COUNT" --argjson cache "$(c_cache_json "$before" "$after")" \
    --argjson capped "$plafonne" --arg from "$from" \
    '{cap_mib:$cap, heap_mib:(if $from == "x" then null else $heap end), status:$status, errors:$errors, oom_killed:($oom=="true"), wall_s:$wall,
      round_s:$round, driver_timeout_s:$timeout, timeout_capped:($capped == 1), count:$count, expected:$expected,
      from:$from, load:"full", cache:$cache}' \
    >> "$OUT/squeeze-$moteur.jsonl"
  log "$label → $status (round ${round_s:-?}s, délai ${tmo}s, erreurs ${erreurs:-?}, OOM $oom, _count ${count_now}, ${wall}s, vidage ${C_DROP:-?})"
  [ "$moteur" = surch ] && c_reopen_check "$label" "$name"
  transition_end squeeze "$name"
  D_STEP_STATUS=$status
  D_STEP_ROUND_S=$round_s
}

# `d_budget <réserve_s> <round_ref_s>` : 0 si un palier tient avant l'échéance
# moins la réserve ; pose D_LEFT et D_NEED.
d_budget() {
  local reserve=$1 round_ref=${2:-0}
  D_LEFT=$(( RUN_DEADLINE_EPOCH - $(date -u +%s) - reserve ))
  D_NEED=$(( T_READY + round_ref * 12 / 10 + 120 ))
  [ "$D_LEFT" -ge "$D_NEED" ]
}

# `d_ladder <es|surch> "<montée>" "<descente>" <mode_descente> <réserve_s>`
# 1. jambe au cap de service (déjà jouée : C_LEG_STATUS_<m>, C_ROUND_S_<m>) ;
# 2. palier de RÉFÉRENCE au cap D_REF (même règle pour les deux moteurs) ;
# 3. référence = round le plus court parmi les « pass » au cap de service et au
#    cap de référence ; délai d'un palier = F × référence (≥ SQUEEZE_MIN, ≤
#    D_STEP_MAX, raccourci par l'échéance → `deadline`) ;
# 4. la jambe au cap de service est jugée sur la même règle (round > délai →
#    `slow`) ; lente ou en échec : on MONTE (premier « pass » = plancher, le
#    palier dessous est en échec) ; sinon on DESCEND (séquentiel, ou bas de
#    grille d'abord puis dichotomie).
d_ladder() {
  local moteur=$1 montee=$2 descente=$3 mode=$4 reserve=$5
  local jsonl=$OUT/squeeze-$moteur.jsonl report=$OUT/squeeze-$moteur.json cap ref_cap stopped_by='' direction=none
  # run-e : la référence peut avoir été jouée AVANT la jambe au cap de service
  # (D_PREREF_STATUS_<moteur>, D_PREREF_ROUND_<moteur>) ; sa ligne est déjà
  # dans le journal des paliers, qui n'est alors pas remis à zéro.
  local v_pre="D_PREREF_STATUS_$moteur" v_pre_round="D_PREREF_ROUND_$moteur"
  [ -n "${!v_pre:-}" ] || : > "$jsonl"
  cap=${MEM_ENGINE%m}
  ref_cap=$D_REF_CAP
  local v_status="C_LEG_STATUS_$moteur" v_round="C_ROUND_S_$moteur" v_cache="C_LEG_CACHE_$moteur"
  local leg_status=${!v_status:-absent} leg_round leg_judged ref_status=absent ref_round='' r_ref='' tmo='' i mib lo hi n premier=1
  leg_round=$(c_int "${!v_round:-}")
  local leg_json=$OUT/load-$moteur.json erreurs oom_leg
  erreurs=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$leg_json" 2>/dev/null || echo null)
  [ -n "$erreurs" ] || erreurs=null
  oom_leg=$(jq -r '[.rounds[]? | .oom_killed] | any' "$OUT/load-$moteur-rounds.json" 2>/dev/null || echo false)

  # 2. référence
  if [ -n "${!v_pre:-}" ]; then
    ref_status=${!v_pre}
    ref_round=${!v_pre_round:-}
    log "$moteur : référence déjà jouée à ${ref_cap} MiB (${ref_status}, round ${ref_round:-?}s)"
  elif d_budget "$reserve" "$leg_round"; then
    local ref_tmo=$D_REF_TIMEOUT_S plaf=0
    if [ $(( D_LEFT - T_READY - 60 )) -lt "$ref_tmo" ]; then ref_tmo=$(( D_LEFT - T_READY - 60 )); plaf=1; fi
    d_step "$moteur" "$ref_cap" "$ref_tmo" "$plaf" reference
    ref_status=$D_STEP_STATUS
    ref_round=$D_STEP_ROUND_S
  else
    log "$moteur : échéance trop proche pour le palier de référence ${ref_cap} MiB (${D_LEFT}s après réserve)"
    ref_status=deadline
  fi
  [ "$ref_status" = pass ] && r_ref=$ref_round
  if [ "$leg_status" = pass ] && [ "$leg_round" -gt 0 ]; then
    if [ -z "$r_ref" ] || [ "$leg_round" -lt "$r_ref" ]; then r_ref=$leg_round; fi
  fi

  # 3-4. jugement de la jambe et direction
  leg_judged=$leg_status
  if [ -n "$r_ref" ]; then
    tmo=$(( r_ref * D_SLOW_FACTOR_PCT / 100 ))
    [ "$tmo" -lt "$SQUEEZE_MIN_TIMEOUT_S" ] && tmo=$SQUEEZE_MIN_TIMEOUT_S
    if [ "$leg_status" = pass ] && [ "$leg_round" -gt "$tmo" ]; then leg_judged=slow; fi
  fi
  jq -nc --argjson cap "$cap" --argjson heap "$(( cap / 2 ))" --arg status "$leg_judged" --arg raw "$leg_status" \
    --argjson errors "$(printf '%s' "$erreurs" | jq -c '. // null' 2>/dev/null || echo null)" \
    --arg oom "$oom_leg" --argjson cache "${!v_cache:-null}" --argjson round "${leg_round:-0}" \
    --argjson rounds "$(jq -c '.rounds_completed // 0' "$OUT/load-$moteur-rounds.json" 2>/dev/null || echo 0)" \
    '{cap_mib:$cap, heap_mib:$heap, status:$status, leg_status:$raw, errors:$errors, oom_killed:($oom == "true"), wall_s:null,
      round_s:(if $round > 0 then $round else null end), driver_timeout_s:null, from:"load-leg", load:"full", rounds_completed:$rounds, cache:$cache}' >> "$jsonl"

  local -a grid=()
  if [ -z "$r_ref" ]; then
    stopped_by=no_reference
    log "$moteur : aucune référence (jambe $leg_status, référence $ref_status) — pas d'échelle, plancher non démontré"
  elif [ "$leg_judged" = pass ]; then
    direction=down
    # shellcheck disable=SC2086
    mapfile -t grid < <(printf '%s\n' $descente | sed '/^$/d' | awk -v c="$cap" '$1 < c' | sort -rn)
  elif [ "$leg_judged" = slow ] || [ "$leg_judged" = fail ]; then
    direction=up
    # shellcheck disable=SC2086
    mapfile -t grid < <(printf '%s\n' $montee | sed '/^$/d' | awk -v c="$cap" -v r="$ref_cap" '$1 > c && $1 < r' | sort -n)
  else
    stopped_by="serve_cap_$leg_judged"
  fi
  log "$moteur : référence ${r_ref:-?}s (jambe ${leg_round}s $leg_status, ${ref_cap} MiB ${ref_round:-?}s $ref_status), délai ${tmo:-?}s (${D_SLOW_FACTOR_PCT} %), cap de service jugé $leg_judged → direction $direction, grille [${grid[*]}]"

  n=${#grid[@]}
  local -A statut=()
  if [ "$direction" = up ]; then
    # Montée : premier « pass » = plancher (le palier dessous est lent ou en
    # échec) ; sinon le cap de référence lui-même.
    stopped_by=$leg_judged
    for (( i = 0; i < n; i++ )); do
      mib=${grid[$i]}
      if ! d_budget "$reserve" "$r_ref"; then stopped_by=deadline; break; fi
      local step_tmo=$tmo plaf=0
      [ "$step_tmo" -gt "$D_STEP_MAX_S" ] && { step_tmo=$D_STEP_MAX_S; plaf=1; }
      if [ $(( D_LEFT - T_READY - 60 )) -lt "$step_tmo" ]; then step_tmo=$(( D_LEFT - T_READY - 60 )); plaf=1; fi
      d_step "$moteur" "$mib" "$step_tmo" "$plaf" squeeze
      statut[$mib]=$D_STEP_STATUS
      case "$D_STEP_STATUS" in
        pass) break ;;
        fail|slow) stopped_by=$D_STEP_STATUS ;;
        *) stopped_by=$D_STEP_STATUS; break ;;
      esac
    done
  elif [ "$direction" = down ] && [ "$mode" = pivot ]; then
    # run-e (conseil surch, 1fd9812) : le pivot d'abord (D_PIVOT_MIB, 1792) ;
    # tenu → on descend sous lui (1536 si le temps le permet) jusqu'au premier
    # échec ; lent ou en échec → on remonte vers le cap de service (2048, puis
    # 3072) jusqu'au premier pass. Le plancher reste le plus bas pass, encadré
    # par le palier de grille juste dessous.
    local -a sous=() dessus=()
    local g
    for g in "${grid[@]}"; do
      if [ "$g" -lt "$D_PIVOT_MIB" ]; then sous+=("$g"); elif [ "$g" -gt "$D_PIVOT_MIB" ]; then dessus+=("$g"); fi
    done
    mapfile -t dessus < <(printf '%s\n' "${dessus[@]}" | sed '/^$/d' | sort -n)
    local -a file_attente=("$D_PIVOT_MIB")
    local sens=pivot statut_pivot=''
    while [ "${#file_attente[@]}" -gt 0 ]; do
      mib=${file_attente[0]}; file_attente=("${file_attente[@]:1}")
      if ! d_budget "$reserve" "$r_ref"; then
        log "$moteur : échéance trop proche pour ${mib} MiB (${D_LEFT}s restants après réserve)"
        stopped_by=deadline; break
      fi
      local step_tmo=$tmo plaf=0
      [ "$step_tmo" -gt "$D_STEP_MAX_S" ] && { step_tmo=$D_STEP_MAX_S; plaf=1; }
      if [ $(( D_LEFT - T_READY - 60 )) -lt "$step_tmo" ]; then step_tmo=$(( D_LEFT - T_READY - 60 )); plaf=1; fi
      d_step "$moteur" "$mib" "$step_tmo" "$plaf" squeeze
      statut[$mib]=$D_STEP_STATUS
      if [ "$sens" = pivot ]; then
        statut_pivot=$D_STEP_STATUS
        case "$D_STEP_STATUS" in
          pass) sens=down; file_attente=("${sous[@]}"); [ "${#sous[@]}" -gt 0 ] || stopped_by=grid_end ;;
          fail|slow) sens=up; file_attente=("${dessus[@]}"); [ "${#dessus[@]}" -gt 0 ] || stopped_by=$D_STEP_STATUS ;;
          *) stopped_by=$D_STEP_STATUS; break ;;
        esac
      elif [ "$sens" = down ]; then
        case "$D_STEP_STATUS" in
          pass) [ "${#file_attente[@]}" -gt 0 ] || stopped_by=grid_end ;;
          fail|slow) stopped_by=$D_STEP_STATUS; break ;;
          *) stopped_by=$D_STEP_STATUS; break ;;
        esac
      else
        case "$D_STEP_STATUS" in
          pass) stopped_by=${statut_pivot}; local prec; for prec in "${dessus[@]}"; do [ "$prec" -lt "$mib" ] && stopped_by=${statut[$prec]:-$stopped_by}; done; break ;;
          fail|slow) stopped_by=$D_STEP_STATUS ;;
          *) stopped_by=$D_STEP_STATUS; break ;;
        esac
      fi
    done
  elif [ "$direction" = down ]; then
    lo=-1; hi=$n
    while [ -z "$stopped_by" ]; do
      if [ "$mode" = bottom-first ]; then
        [ $(( hi - lo )) -gt 1 ] || break
        if [ "$premier" = 1 ]; then i=$(( n - 1 )); else i=$(( (lo + hi) / 2 )); fi
        premier=0
      else
        i=$(( lo + 1 ))
        [ "$i" -lt "$n" ] || break
      fi
      mib=${grid[$i]}
      if ! d_budget "$reserve" "$r_ref"; then
        log "$moteur : échéance trop proche pour ${mib} MiB (${D_LEFT}s restants après réserve, ${D_NEED}s requis)"
        stopped_by=deadline
        break
      fi
      local step_tmo=$tmo plaf=0
      [ "$step_tmo" -gt "$D_STEP_MAX_S" ] && { step_tmo=$D_STEP_MAX_S; plaf=1; }
      if [ $(( D_LEFT - T_READY - 60 )) -lt "$step_tmo" ]; then step_tmo=$(( D_LEFT - T_READY - 60 )); plaf=1; fi
      d_step "$moteur" "$mib" "$step_tmo" "$plaf" squeeze
      statut[$mib]=$D_STEP_STATUS
      case "$D_STEP_STATUS" in
        pass) lo=$i ;;
        fail|slow) hi=$i; [ "$mode" != sequential ] || stopped_by=$D_STEP_STATUS ;;
        *) stopped_by=$D_STEP_STATUS ;;
      esac
    done
    if [ -z "$stopped_by" ]; then
      if [ "$hi" -lt "$n" ]; then stopped_by=${statut[${grid[$hi]}]}; else stopped_by=grid_end; fi
    fi
  fi

  local ladder_json
  # shellcheck disable=SC2086
  ladder_json=$(printf '%s\n' "$ref_cap" $montee "$cap" $descente | sed '/^$/d' | sort -rnu | jq -R 'tonumber' | jq -s -c . 2>/dev/null || echo '[]')
  jq -s --arg engine "$moteur" --argjson ladder "$ladder_json" --arg stopped "$stopped_by" --arg mode "$mode" \
     --arg direction "$direction" --arg at "$(date -u +%FT%TZ)" --argjson tmo "${tmo:-null}" --arg pid "$C_PROTOCOL_ID" \
     --argjson rref "${r_ref:-null}" --argjson refcap "$ref_cap" --argjson factor "$D_SLOW_FACTOR_PCT" --argjson stepmax "$D_STEP_MAX_S" \
    '{schema:"campaign-v1/squeeze", engine:$engine, at:$at, ladder_mib:$ladder, mode:$mode, direction:$direction,
      order_tested_mib:[.[] | select(.from == "squeeze") | .cap_mib],
      replay:"load-corpus.json (full load, 1 driver round per step)", load:"full", driver_timeout_s:$tmo, steps:.,
      floor_mib:([.[] | select(.status == "pass") | .cap_mib] | min // null),
      lower_bound_mib:(([.[] | select(.status == "pass") | .cap_mib] | min) as $f | if $f == null then null else ([.[] | select((.status == "fail" or .status == "slow") and .cap_mib < $f) | .cap_mib] | max // null) end),
      tested_min_mib:([.[].cap_mib] | min // null),
      stopped_by:$stopped,
      reference:{cap_mib:$refcap, round_s:$rref, slow_factor_pct:$factor, step_max_s:$stepmax,
        rule:"reference = shortest passing round at the service cap or at the reference cap (same rule for ES and surch); a step (and the service-cap leg) is slow when its round exceeds slow_factor_pct % of the reference; a timeout shortened by step_max_s or by the run deadline gives deadline, never slow"},
      protocol_id:$pid,
      protocol:"run-d: before the service-cap leg, the reference step and every step, all engines stopped, sync + drop_caches, fresh container on the same volume (page cache charged to the stepped cgroup), ES heap = cap/2, _count re-read, full load corpus; slowness judged against the engine reference round",
      cache_protocol:{stop_before_drop:true, drop_caches_per_step:true, fresh_container_per_step:true, full_load_per_step:true,
        steps_total:length,
        steps_drop_applied:([.[] | select(.cache.drop_applied == true)] | length),
        steps_drop_simulated:([.[] | select(.cache.drop_simulated == true)] | length),
        drop_applied_all:(length > 0 and all(.[]; .cache.drop_applied == true and (.cache.drop_simulated // false) == false)),
        steps_with_engine_running_at_drop:([.[] | select((.cache.engines_running_at_drop // []) | length > 0)] | length),
        steps_cache_charged:([.[] | select(.cache.charged == true)] | length)},
      floor_rule:"lowest cap with status=pass; a floor only when stopped_by is fail, slow or grid_end and the next grid step below failed (review-fix3 F3), else an upper bound"}' \
    "$jsonl" > "$report" 2>/dev/null \
    || echo '{"schema":"campaign-v1/squeeze","steps":[],"floor_mib":null,"stopped_by":"write_error"}' > "$report"
  rm -f "$jsonl"
  log "$moteur : plancher $(jq -r '.floor_mib // "aucun"' "$report" 2>/dev/null) MiB (minorant $(jq -r '.lower_bound_mib // "aucun"' "$report" 2>/dev/null)), arrêt : $stopped_by, direction $direction, paliers testés [$(jq -r '.order_tested_mib | join(" ")' "$report" 2>/dev/null)]"
}

# ---- (4) moteurs au cap de service pour la parité et les requêtes réelles ----
d_start_service() {
  local moteur=$1
  if [ "$moteur" = es ]; then
    transition_begin restart "$ES_NAME" "cap de service $ES_NAME"
    es_docker_run "$MEM_ENGINE" "$ES_HEAP" >/dev/null
    wait_http "$ES_URL" "$ES_NAME" 300
    transition_end restart "$ES_NAME"
    record_caps "$ES_NAME" "$ES_NAME-service"
  else
    transition_begin restart "$SURCH_NAME" "cap de service $SURCH_NAME"
    surch_docker_run "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" "$MEM_ENGINE" >/dev/null
    wait_http "$SURCH_URL" "$SURCH_NAME" 300
    transition_end restart "$SURCH_NAME"
    record_caps "$SURCH_NAME" "$SURCH_NAME-service"
    surch_conditions_record "$SURCH_NAME"
  fi
  SQUEEZE_RESTARTED=0
}

# ---- (5) requêtes réelles ----------------------------------------------------
# Les valeurs (corps, identifiants, écarts) restent dans $BENCH_PRIVATE ; $OUT
# ne reçoit que des comptes (realq-prep.json, realq-summary.json, méta).
D_REALQ_PREPARED=0
d_realq_prepare() {
  [ "$DRY" = "1" ] && { log "DRY requêtes réelles : préparation de $(basename "$REALQ_FILE") (garde des préfixes de date, plafond $REALQ_MAX)"; return 0; }
  if [ "$REALQ_ON" != 1 ] || [ ! -s "$REALQ_FILE" ]; then
    log "requêtes réelles : désactivées ou fichier absent ($REALQ_FILE)"
    jq -nc --arg why "$([ "$REALQ_ON" != 1 ] && echo disabled || echo input_missing)" '{schema:"campaign-v1/realq-prep", status:"not_run", reason:$why}' > "$OUT/realq-prep.json"
    return 0
  fi
  mkdir -p "$BENCH_PRIVATE/realq"
  chmod 700 "$BENCH_PRIVATE" "$BENCH_PRIVATE/realq" 2>/dev/null || true
  local rc=0
  timeout 600 node "$C/realq.mjs" prepare --requests "$REALQ_FILE" --mapping "$MAPPING" --max "$REALQ_MAX" \
      --out-plan "$BENCH_PRIVATE/realq/plan.jsonl" --out-summary "$OUT/realq-prep.json" \
      2> "$BENCH_PRIVATE/realq/prepare.log" || rc=$?
  if [ "$rc" = 0 ] && [ -s "$BENCH_PRIVATE/realq/plan.jsonl" ]; then
    D_REALQ_PREPARED=1
    log "requêtes réelles : $(jq -r '.planned // "?"' "$OUT/realq-prep.json" 2>/dev/null) planifiée(s), $(jq -c '.excluded // {}' "$OUT/realq-prep.json" 2>/dev/null | tr -d '"') exclue(s)"
  else
    log "requêtes réelles : préparation en échec (rc=$rc), phase sautée"
  fi
  return 0
}

d_realq() {
  phase realq
  if [ "$DRY" = "1" ]; then log "DRY requêtes réelles : ES seul puis surch seul au cap de service, délai ${REALQ_TIMEOUT_MS} ms, budget ${REALQ_BUDGET_S}s par moteur, écarts à ex aequo près, valeurs dans $BENCH_PRIVATE"; return 0; fi
  if [ "$D_REALQ_PREPARED" != 1 ]; then
    jq -nc '{schema:"campaign-v1/realq-summary", status:"not_run"}' > "$OUT/realq-summary.json"
    return 0
  fi
  local p=$BENCH_PRIVATE/realq budget=$REALQ_BUDGET_S left
  left=$(( RUN_DEADLINE_EPOCH - $(date -u +%s) - D_PACK_RESERVE_S ))
  if [ $(( left / 2 - 120 )) -lt "$budget" ]; then budget=$(( left / 2 - 120 )); fi
  if [ "$budget" -lt 60 ]; then
    log "requêtes réelles : échéance trop proche (${left}s), phase sautée"
    jq -nc '{schema:"campaign-v1/realq-summary", status:"deadline"}' > "$OUT/realq-summary.json"
    return 0
  fi
  stop_all_engines
  d_start_service es
  timeout $(( budget + 300 )) node "$C/realq.mjs" replay --plan "$p/plan.jsonl" --url "$ES_URL" --index "$INDEX" --engine es \
      --out "$p/es.jsonl" --timeout-ms "$REALQ_TIMEOUT_MS" --budget-s "$budget" 2> "$p/replay-es.log" || log "requêtes réelles ES : sortie non nulle"
  [ -s "$p/es.jsonl.meta.json" ] && cp "$p/es.jsonl.meta.json" "$OUT/realq-es-meta.json"
  stop_engine "$ES_NAME"
  d_start_service surch
  c_reopen_check realq-surch "$SURCH_NAME"
  c_fp_begin realq-surch "$SURCH_VOLUME"
  timeout $(( budget + 300 )) node "$C/realq.mjs" replay --plan "$p/plan.jsonl" --url "$SURCH_URL" --index "$INDEX" --engine surch \
      --out "$p/surch.jsonl" --timeout-ms "$REALQ_TIMEOUT_MS" --budget-s "$budget" 2> "$p/replay-surch.log" || log "requêtes réelles surch : sortie non nulle"
  c_fp_end realq-surch "$SURCH_VOLUME"
  [ -s "$p/surch.jsonl.meta.json" ] && cp "$p/surch.jsonl.meta.json" "$OUT/realq-surch-meta.json"
  timeout 600 node "$C/realq.mjs" diff --plan "$p/plan.jsonl" --es "$p/es.jsonl" --surch "$p/surch.jsonl" \
      --out-private "$p/details.jsonl" --out-summary "$OUT/realq-summary.json" 2> "$p/diff.log" \
    || log "requêtes réelles : écarts non calculés"
  log "requêtes réelles : $(jq -c '.counts // .classes // {}' "$OUT/realq-summary.json" 2>/dev/null | tr -d '"' | cut -c1-300)"
  stop_all_engines
}

# ---- (5b) sonde de l'agrégat non borné -------------------------------------
# POST /agg aggs=[sex, lastName] sans filtre : le backend épuise toutes les
# pages composites (1 000 buckets) ; à 28,9 M, des heures. Rapporté seulement :
# pages reçues en D_AGG_SONDE_CAP_MS et ms par page, par moteur. La pile backend
# est éteinte juste après (sinon sa boucle de pages continuerait sur le moteur).
d_agg_sonde() {
  phase agg-sonde
  if [ "$DRY" = "1" ]; then log "DRY sonde agrégat non borné : POST /agg sexe × nom, $(( D_AGG_SONDE_CAP_MS / 1000 ))s par moteur, pile éteinte ensuite"; return 0; fi
  local side name url api left
  for side in es surch; do
    left=$(( RUN_DEADLINE_EPOCH - $(date -u +%s) - D_PACK_RESERVE_S ))
    if [ "$left" -lt $(( D_AGG_SONDE_CAP_MS / 1000 + 600 )) ]; then
      log "sonde agrégat $side : échéance trop proche (${left}s), sautée"
      jq -nc --arg side "$side" '{schema:"campaign-v1/agg-sonde", label:$side, status:"not_run", reason:"deadline"}' > "$OUT/agg-sonde-$side.json"
      continue
    fi
    if [ "$side" = es ]; then name=$ES_NAME; api="http://127.0.0.1:$API_ES_PORT"; else name=$SURCH_NAME; api="http://127.0.0.1:$API_SURCH_PORT"; fi
    [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || echo absent)" = true ] || d_start_service "$side"
    [ "$side" = surch ] && c_fp_begin agg-sonde "$SURCH_VOLUME"
    ext_up "$side" "$name" "$INDEX"
    timeout $(( D_AGG_SONDE_CAP_MS / 1000 + 180 )) node "$ENGINE_BENCH/replay.mjs" --sonde-agg --api "$api" --label "$side" \
        --cap-ms "$D_AGG_SONDE_CAP_MS" --out "$OUT/agg-sonde-$side.json" >&2 \
      || log "sonde agrégat $side : sortie non nulle"
    ext_down "$side"
    [ "$side" = surch ] && c_fp_end agg-sonde "$SURCH_VOLUME"
    [ -s "$OUT/agg-sonde-$side.json" ] || jq -nc --arg side "$side" '{schema:"campaign-v1/agg-sonde", label:$side, status:"error"}' > "$OUT/agg-sonde-$side.json"
  done
  stop_all_engines
}

# Archive PRIVÉE (valeurs des requêtes réelles) : à part de l'archive des
# preuves, poussée sous results/d/private/ ; seuls son nom, sa taille et son
# empreinte entrent dans les preuves (realq-private.json).
d_pack_private() {
  [ "$DRY" = "1" ] && return 0
  local name dir=$RUN/private-pack archive sha bytes pushed=false
  if [ ! -d "$BENCH_PRIVATE" ] || [ -z "$(ls -A "$BENCH_PRIVATE" 2>/dev/null)" ]; then
    jq -nc '{schema:"campaign-v1/realq-private", status:"empty"}' > "$OUT/realq-private.json"
    return 0
  fi
  name="${ROLE_TAG}-$(hostname -s 2>/dev/null || echo vm)-$(date -u +%Y%m%dT%H%M%SZ)-private.tar.zst"
  mkdir -p "$dir"; chmod 700 "$dir" 2>/dev/null || true
  archive=$dir/$name
  if ! timeout 900 tar --zstd -cf "$archive" -C "$BENCH_PRIVATE" .; then
    log "archive privée non écrite"
    jq -nc '{schema:"campaign-v1/realq-private", status:"tar_error"}' > "$OUT/realq-private.json"
    return 0
  fi
  chmod 600 "$archive" 2>/dev/null || true
  sha=$(sha256sum "$archive" | cut -d' ' -f1); bytes=$(stat -c %s "$archive")
  ( cd "$dir" && sha256sum "$name" > "$name.sha256" )
  if [ "$PUSH" = "1" ] && [ "$S3_ON" = "1" ]; then
    local s5 dest="s3://$S3_BUCKET/$S3_PREFIX/results/$ROLE_TAG/private"
    s5=$(command -v s5cmd || true)
    if [ -n "$s5" ] && timeout 1800 "$s5" --endpoint-url "$S3_ENDPOINT" cp "$archive" "$dest/$name" >/dev/null \
       && timeout 300 "$s5" --endpoint-url "$S3_ENDPOINT" cp "$archive.sha256" "$dest/$name.sha256" >/dev/null; then
      pushed=true
      log "archive privée poussée : results/$ROLE_TAG/private/$name ($bytes octets)"
    else
      log "ATTENTION archive privée non poussée"
    fi
  fi
  jq -nc --arg name "$name" --arg sha "$sha" --argjson bytes "$bytes" --argjson pushed "$pushed" \
    '{schema:"campaign-v1/realq-private", status:"ok", archive:$name, sha256:$sha, bytes:$bytes, pushed:$pushed,
      key:("results/d/private/" + $name),
      note:"real-query values (request bodies, hit ids, per-request differences) live only in this archive; it stays in the bucket and in tmp/bench-cache, never in the repository"}' \
    > "$OUT/realq-private.json"
}

eval "$(declare -f finalize | sed '1s/^finalize/lib_finalize/')"
finalize() {
  if [ "$FINALIZED" != "1" ]; then
    d_pack_private || log "archive privée : erreur"
  fi
  lib_finalize "$@"
}

d_write_plan() {
  jq -nc --arg up "$LADDER_ES_UP" --arg down "$LADDER_ES_DOWN" --arg surch "$LADDER_SURCH" --argjson ref "$D_REF_CAP" \
    --argjson res "$D_ROUNDS_ES" --argjson rsu "$D_ROUNDS_SURCH" --argjson f "$D_SLOW_FACTOR_PCT" --argjson stepmax "$D_STEP_MAX_S" \
    --argjson deadline "$(( RUN_DEADLINE_EPOCH - $(date -u +%s) ))" --arg env "$(printf '%s ' "${SURCH_MANIFEST_ENV[@]}")" --arg image "$SURCH_IMAGE" \
    --arg snap "$SNAP_SOURCE_PATH" --argjson realq "$REALQ_ON" --argjson probe "$S3_PROBE_ON" \
    '{plan:{role:"d", image:$image, surch_env_from_manifest:($env | split(" ") | map(select(length > 0))), surch_source:("restore " + $snap),
      ladder_es_up:($up | split(" ") | map(select(length > 0) | tonumber)), ladder_es_down:($down | split(" ") | map(select(length > 0) | tonumber)),
      ladder_surch:($surch | split(" ") | map(select(length > 0) | tonumber)), reference_cap_mib:$ref, slow_factor_pct:$f, step_max_s:$stepmax,
      rounds_es:$res, rounds_surch:$rsu, realq:($realq == 1), s3_probe:($probe == 1), runner_deadline_s:$deadline}}' >> "$OUT/dry-run.txt"
}

eval "$(declare -f collect_evidence | sed '1s/^collect_evidence/c_collect_evidence/')"
collect_evidence() {
  c_collect_evidence || log "collecte de C partielle"
  [ "$DRY" = "1" ] && return 0
  {
    echo "role: $ROLE_TAG ($RUNNER_TAG.sh, protocol $C_PROTOCOL_ID); surch source: $D_SURCH_SOURCE ($SNAP_SOURCE_PATH, read-only repository)"
    echo "ladders: es up [$LADDER_ES_UP] down [$LADDER_ES_DOWN] ($D_ES_DOWN_MODE), surch [$LADDER_SURCH] ($D_SURCH_DOWN_MODE), reference cap ${D_REF_CAP:-?} MiB, slow factor ${D_SLOW_FACTOR_PCT} %, step max ${D_STEP_MAX_S}s; service legs: es $D_ROUNDS_ES round(s), surch $D_ROUNDS_SURCH round(s)"
    echo "real queries: $(jq -r '.status // "reported"' "$OUT/realq-summary.json" 2>/dev/null || echo absent) (values in the private archive only, realq-private.json); s3 probe: $(jq -r '.best_aggregate_mb_s // .status // "absent"' "$OUT/s3-probe.json" 2>/dev/null || echo absent) MB/s best aggregate"
  } >> "$OUT/versions.txt" 2>/dev/null || true
}

# Recette (run-d.test.sh) : fonctions chargées, aucun piège ni déroulé.
if [ "${RUN_D_AS_LIB:-0}" = 1 ]; then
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
fi
load_s3
write_surch_env
network_up
start_sampler
prepare_load
prepare_driver
c_corpus_guard
d_realq_prepare
D_REF_CAP=$(d_ref_cap)
[ "$DRY" = "1" ] && d_write_plan
log "budgets : échéance runner $(( (RUN_DEADLINE_EPOCH - T0_EPOCH) / 60 )) min (RUN_MAX_S=${RUN_MAX_S}s moins ${C_BOOT_MARGIN_S}s de boot), cap de référence ${D_REF_CAP} MiB, réserve d'emballage ${D_PACK_RESERVE_S}s"
D_TAIL_RESERVE_S=$(( D_PACK_RESERVE_S + D_PARITY_EST_S + D_RPARITY_EST_S + D_AGG_SONDE_EST_S + (REALQ_ON == 1 ? 2 * REALQ_BUDGET_S + 600 : 0) ))

if phase_enabled s3-probe; then d_s3_probe; fi
if phase_enabled surch-restore; then d_surch_restore; fi

# --- ingest : ES seul ; surch seulement en repli ------------------------------
if phase_enabled ingest; then
  phase ingest
  if [ "$DRY" = "1" ]; then
    log "DRY ingestion ES seule ($CONCURRENCY × $DOCS, --ingest-order sequential) ; surch restauré (repli : ingestion surch)"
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
fi

if phase_enabled idle; then
  phase idle
  log "repos ${IDLE_S}s avant les mesures"
  [ "$DRY" = "1" ] || sleep "$IDLE_S"
fi

# --- surch : jambe, référence, échelle (avant ES : paliers courts) ------------
if phase_enabled surch-load; then
  phase surch-load
  if [ "$DRY" = "1" ]; then
    log "DRY surch-load : $D_ROUNDS_SURCH round(s) à 4608 MiB, référence à ${D_REF_CAP} MiB, échelle [$LADDER_SURCH] ($D_SURCH_DOWN_MODE), montée [$LADDER_ES_UP] si le cap de service est lent"
    phase "ref-surch-$D_REF_CAP"
    for _mib in $LADDER_SURCH; do phase "squeeze-surch-$_mib"; done
  else
    ROUNDS=$D_ROUNDS_SURCH T_LOAD=$D_T_LOAD_SURCH c_service_leg surch
    d_ladder surch "$LADDER_ES_UP" "$LADDER_SURCH" "$D_SURCH_DOWN_MODE" \
      $(( D_TAIL_RESERVE_S + D_T_LOAD_ES + D_ES_REF_EST_S ))
    stop_all_engines
  fi
fi

# --- ES : jambe, référence, échelle -------------------------------------------
if phase_enabled es-load; then
  phase es-load
  if [ "$DRY" = "1" ]; then
    log "DRY es-load : $D_ROUNDS_ES round(s) à 4608 MiB (plafond ${D_T_LOAD_ES}s), référence à ${D_REF_CAP} MiB, montée [$LADDER_ES_UP] si lent, sinon descente [$LADDER_ES_DOWN] ($D_ES_DOWN_MODE)"
    phase "ref-es-$D_REF_CAP"
    for _mib in $LADDER_ES_UP $LADDER_ES_DOWN; do phase "squeeze-es-$_mib"; done
  else
    ROUNDS=$D_ROUNDS_ES T_LOAD=$D_T_LOAD_ES c_service_leg es
    d_ladder es "$LADDER_ES_UP" "$LADDER_ES_DOWN" "$D_ES_DOWN_MODE" "$D_TAIL_RESERVE_S"
    stop_all_engines
  fi
fi

# --- parité (index restauré), parité restaurée (C4), requêtes réelles ---------
if phase_enabled parity; then
  phase parity
  if [ "$DRY" = "1" ]; then
    log "DRY oracle + témoins + piles externes + replay --local (agrégats bornés ; sexe × nom non borné hors parité) + isolation d'alias"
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
    # C4 « 0 erreur sous charge » : la jambe surch de D tourne sur l'index
    # restauré ; son rapport est repris tel quel, avec sa provenance.
    if [ -s "$OUT/load-surch.json" ]; then
      jq '. + {restored_index_alias:{of:"load-surch.json", note:"run D: the surch service-cap leg ran on the index restored from the run C snapshot"}}' "$OUT/load-surch.json" > "$OUT/load-surch-restored.json" 2>/dev/null || true
      jq '. + {restored_index_alias:{of:"load-surch-rounds.json"}}' "$OUT/load-surch-rounds.json" > "$OUT/load-surch-restored-rounds.json" 2>/dev/null || true
    fi
  fi
fi
if [ "$DRY" != "1" ]; then stop_all_engines; fi
if phase_enabled agg-sonde; then d_agg_sonde; fi
if phase_enabled realq; then d_realq; fi

stop_sampler
finalize DONE
exit "$PACK_RC"
