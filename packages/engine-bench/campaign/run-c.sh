#!/usr/bin/env bash
# run-c.sh — runner de la VM C (campaign v1) : course de confirmation réduite
# d'une NOUVELLE image surch (digest et env du manifeste), même VM que A/B'
# (BASIC3-X4C-16G, 1 CPU et 4608 MiB par moteur), ~5 h.
# Référence : tmp/studies/es-to-rust/campaign-v1/run-c-readme.md (anglais).
#
# Ce qui change par rapport à B' (le reste est le protocole gelé de B', même
# corpus 2cf56ab3…, même pilote dérivé, mêmes caps) :
#   - plancher ES VALIDE : avant la jambe de charge et avant CHAQUE palier, tous
#     les moteurs sont arrêtés, `sync; echo 3 > drop_caches`, puis un conteneur
#     NEUF (nouveau cgroup) relit l'index : son cache de pages lui est compté
#     (sur A, il ne l'était pas : ES « tenait » 1024 MiB sans pression) ;
#   - charge COMPLÈTE à chaque palier (load-corpus.json, un round du pilote) ;
#   - jambe de charge : un round = une invocation du pilote, rapport écrit tout
#     de suite (B' : ES tué à T_LOAD sans rapport), plafond de jambe 90 min,
#     délai dépassé = `slow`, jamais `fail` ; fusion par load-merge.mjs ;
#   - échelle ES 4608 (jambe) puis 4096 → 512, en DERNIER et bornée par
#     l'échéance (le volet surch passe d'abord) ; échelle surch 4608 (jambe),
#     3072, 2560, 2048, 1536 ;
#   - env surch lu dans le manifeste (`.surch.env.values`, une seule entrée avec
#     le digest) et appliqué à TOUT conteneur surch ; SURCH_SOURCE_FETCH_PROFILE*,
#     SURCH_FUZZY_UNION*, SURCH_ORDERED_SORT* absents (retirés, refusés) ;
#   - jambes informatives « caches ouverts » supprimées ; index restauré chargé
#     sur RESTORED_ROUNDS (défaut 1) round(s) ;
#   - bundle 19 (image M3 508ff2a) : RUST_LOG du manifeste, ligne « index
#     reopened … » relevée sur chaque conteneur rouvert (surch-index-reopen.json,
#     signalé, non bloquant) ; corpus rejoués gardés avant la course
#     (corpus-guard.mjs : préfixes de date 4 à 6, jamais 3 ni 7, lecture seule ;
#     violation = arrêt) ; aucun snapshot ni écriture après la restauration
#     (snapshot refusé, empreinte du volume par jambe, relevé du proxy :
#     surch-readonly.json) ; mémoire lue dans memory.stat (anon, file,
#     pgmajfault), jamais dans les jauges de préfixes (0 en mode disque).
#
#   ingest          bulk.mjs 30 × 500, ES seul puis surch seul (P4)
#   idle            repos (défaut 5 min)
#   parity          oracle + témoins + piles backend + replay --local + alias
#   es-load         démarrage à froid d'ES (cache vidé), ROUNDS rounds
#   surch-load      démarrage à froid de surch, ROUNDS rounds, puis paliers
#                   squeeze-surch-<MiB>, puis surch-service (cap de service)
#   surch-snapshot  snapshot S3            surch-restore   restauration + charge
#   restored-parity replay --api sur l'index restauré + compare.mjs
#   es-squeeze      paliers squeeze-es-<MiB> jusqu'à l'échéance moins l'emballage
#   pack            preuves, memoire.json, archive, marqueur, poussée results/c
#
#   ./run-c.sh --dry-run                  imprime le plan, ne touche à rien
#   ./run-c.sh --check-expected           vérifie expected-files-c.txt
#   ./run-c.sh --local | --no-poweroff | --no-push | --phases=a,b
#   ./run-c.sh --ladder-es="4096 2048" --ladder-surch="3072" --no-es-ladder
#   ./run-c.sh --es-ladder-mode=bisect --surch-ladder-mode=bottom-first
#              (modes : bisect | sequential | bottom-first) --rounds=N --restored-rounds=N
#   ./run-c.sh --expect-count=N --corpus=<f> --idle=S
#
# Aucun `.env` n'est lu, aucun secret n'est affiché (mêmes règles que run-b.sh,
# dont ce script source les fonctions avec RUN_B_AS_LIB=1).
set -Eeuo pipefail
export LC_ALL=C
export HOME=${HOME:-/root}

IN=${BENCH_IN:-/srv/bench/in}
OUT=${BENCH_OUT:-/srv/bench/out}
RUN=${BENCH_RUN:-/srv/bench/run}
[ -s "$RUN/bench.env" ] && . "$RUN/bench.env"
C=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

# ---- valeurs du rôle c, posées AVANT la bibliothèque (qui garde `${X:-…}`) ---
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-c}
S3_SNAP_PATH=${S3_SNAP_PATH:-snap/c-$RUN_ID}
# Couche 3 (bootstrap, minuteur systemd) : RUN_MAX_S depuis le DÉBUT du boot.
# Le runner démarre ~10-15 min plus tard : son échéance retire cette marge.
RUN_MAX_S=${RUN_MAX_S:-18900}
C_BOOT_MARGIN_S=${C_BOOT_MARGIN_S:-1200}
if [ "${RUN_DEADLINE_EPOCH:-0}" = "0" ]; then
  RUN_DEADLINE_EPOCH=$(( $(date -u +%s) + RUN_MAX_S - C_BOOT_MARGIN_S ))
fi
ROLE_TAG=c
RUNNER_TAG=run-c
EXPECTED_FILES=${EXPECTED_FILES:-$C/expected-files-c.txt}
RUN_B_AS_LIB=1
[ -s "$C/run-b.sh" ] || { printf '[run-c] FAIL: run-b.sh absent de %s (bibliothèque du runner)\n' "$C" >&2; exit 1; }
# shellcheck source=run-b.sh
. "$C/run-b.sh"

# ---- réglages de la VM C (après la bibliothèque, qui pose les budgets) -------
# T_LOAD : plafond d'une JAMBE de charge (tous ses rounds), 90 min (analysis-b :
# ES à ~1,7× le temps de A, tué à 45 min sur B').
T_LOAD=${C_T_LOAD:-5400}
RESTORED_ROUNDS=${RESTORED_ROUNDS:-1}
LADDER_ES=${LADDER_ES:-4096 3584 3072 2560 2048 1536 1024 512}
LADDER_SURCH=${LADDER_SURCH:-3072 2560 2048 1536}
# Délai d'un palier : 2,5 × la durée médiane d'un round de la jambe (même
# facteur que B'), jamais moins de SQUEEZE_MIN_TIMEOUT_S.
C_SQUEEZE_FACTOR_PCT=${C_SQUEEZE_FACTOR_PCT:-250}
# Réserves : emballage (preuves, manifest-verify, tar, poussée), et ce qui suit
# l'échelle surch (snapshot, restauration, charge restaurée, parité restaurée).
C_PACK_RESERVE_S=${C_PACK_RESERVE_S:-1800}
C_SNAP_EST_S=${C_SNAP_EST_S:-600}
C_RESTORE_EST_S=${C_RESTORE_EST_S:-900}
C_RPARITY_EST_S=${C_RPARITY_EST_S:-1200}
C_PROTOCOL_ID=c-cache-charged-v1
ES_LADDER_ON=1
ES_LADDER_MODE=${ES_LADDER_MODE:-bisect}
SURCH_LADDER_MODE=${SURCH_LADDER_MODE:-bottom-first}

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
    --ladder-es=*) LADDER_ES=${arg#*=} ;;
    --ladder-surch=*) LADDER_SURCH=${arg#*=} ;;
    --no-es-ladder) ES_LADDER_ON=0 ;;
    --es-ladder-mode=*) ES_LADDER_MODE=${arg#*=} ;;
    --surch-ladder-mode=*) SURCH_LADDER_MODE=${arg#*=} ;;
    --rounds=*) ROUNDS=${arg#*=} ;;
    --restored-rounds=*) RESTORED_ROUNDS=${arg#*=} ;;
    -h|--help) sed -n '2,/^set -Eeuo/p' "$0" | grep -v '^set -Eeuo' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'usage : %s [--local] [--no-poweroff] [--dry-run] [--check-expected] [--no-push] [--phases=a,b] [--ladder-es="4096 …"] [--ladder-surch="3072 …"] [--no-es-ladder] [--es-ladder-mode=M] [--surch-ladder-mode=M] [--rounds=N] [--restored-rounds=N] [--expect-count=N] [--corpus=<fichier>] [--scale=<label>] [--idle=S]\n' "$0" >&2; exit 2 ;;
  esac
done
for _m in "$ES_LADDER_MODE" "$SURCH_LADDER_MODE"; do
  case "$_m" in bisect|sequential|bottom-first) ;; *) printf '[run-c] mode d'"'"'échelle inconnu : %s (bisect, sequential, bottom-first)\n' "$_m" >&2; exit 2 ;; esac
done
unset _m
for _l in $LADDER_ES $LADDER_SURCH $RESTORED_ROUNDS $ROUNDS; do
  [[ "$_l" =~ ^[0-9]+$ ]] || { printf '[run-c] valeur non entière : %s\n' "$_l" >&2; exit 2; }
done
unset _l

[ "${C_DEFER_INIT:-0}" = 1 ] || init_outputs

# ---- env surch : une seule entrée, le manifeste ------------------------------
# Le digest (`.surch.tag`, lu par la bibliothèque) et l'env (`.surch.env.values`)
# viennent du même manifeste : changer d'image (M3, par exemple) = refaire le
# bundle, rien à modifier ici. Câblage du conteneur (hôte, port, /data) : au
# runner. Bascules (SURCH_FUZZY_UNION*, SURCH_ORDERED_SORT*,
# SURCH_SOURCE_FETCH_PROFILE*) : refusées.
SURCH_MANIFEST_ENV=()
SURCH_MANIFEST_IGNORED=()
SURCH_MANIFEST_STATUS=absent
c_surch_env_from_manifest() {
  SURCH_MANIFEST_ENV=()
  SURCH_MANIFEST_IGNORED=()
  local m=$IN/manifest.json k v
  [ -s "$m" ] || { SURCH_MANIFEST_STATUS=absent; return 0; }
  SURCH_MANIFEST_STATUS=$(jq -r '.surch.env.status // "absent"' "$m" 2>/dev/null || echo illisible)
  while IFS=$'\t' read -r k v; do
    [ -n "$k" ] || continue
    if [[ "$k" =~ $SURCH_TOGGLES_RE ]]; then
      die "manifeste : $k posé dans .surch.env.values (défaut exigé : variable absente)"
    fi
    case "$k" in
      SURCH_HOST|SURCH_PORT|SURCH_DATA_DIR) SURCH_MANIFEST_IGNORED+=("$k") ; continue ;;
    esac
    # bundle 19 : RUST_LOG (warn,surch_api=info) vient aussi du manifeste, pour
    # que la ligne « index reopened … » de l'image M3 soit journalisée.
    if ! [[ "$k" =~ ^(SURCH_[A-Z0-9_]+|RUST_LOG)$ ]] || ! [[ "$v" =~ ^[A-Za-z0-9._:,/+=-]*$ ]]; then
      SURCH_MANIFEST_IGNORED+=("$k")
      continue
    fi
    SURCH_MANIFEST_ENV+=("$k=$v")
  done < <(jq -r '(.surch.env.values // {}) | to_entries[] | [.key, (.value | tostring)] | @tsv' "$m" 2>/dev/null || true)
  return 0
}

# Remplace celle de la bibliothèque : base validée (run-b) recouverte par les
# valeurs du manifeste, UNE entrée par nom (pas de doublon `-e`).
surch_env_args() {
  local -A env=(
    [SURCH_HOST]=0.0.0.0 [SURCH_PORT]=9200 [SURCH_ELASTIC_PRODUCT_COMPAT]=1
    [SURCH_DATA_DIR]=/data [SURCH_POSTINGS_DISK]=1 [SURCH_SOURCE_COMPRESS]=1
    [SURCH_FLUSH_BUDGET_BYTES]=${SURCH_FLUSH_BUDGET_BYTES:-268435456}
    [SURCH_MERGE_FANIN]=${SURCH_MERGE_FANIN:-8}
    [SURCH_MERGE_MAX_DOCS]=${SURCH_MERGE_MAX_DOCS:-7000000}
    [SURCH_DENSIFY_BUDGET_DOCS]=${SURCH_DENSIFY_BUDGET_DOCS:-1000000}
  )
  local kv k
  for kv in "${SURCH_MANIFEST_ENV[@]}"; do env[${kv%%=*}]=${kv#*=}; done
  SURCH_RUN_ENV=()
  for k in $(printf '%s\n' "${!env[@]}" | sort); do SURCH_RUN_ENV+=(-e "$k=${env[$k]}"); done
  if [ -n "${SURCH_ENV:-}" ] && [ -s "$SURCH_ENV" ]; then SURCH_RUN_ENV+=(--env-file "$SURCH_ENV"); fi
}

c_surch_env_from_manifest
# G0 `surch_env_complete` : chaque conteneur surch doit porter aussi les noms
# venus du manifeste (SURCH_IDMAP_DISK pour l'image 16512bb).
for _kv in "${SURCH_MANIFEST_ENV[@]}"; do
  case " $SURCH_ENV_REQUIRED " in *" ${_kv%%=*} "*) ;; *) SURCH_ENV_REQUIRED="$SURCH_ENV_REQUIRED ${_kv%%=*}" ;; esac
done
unset _kv
SURCH_ENV_REQUIRED=$(printf '%s\n' $SURCH_ENV_REQUIRED | sort -u | tr '\n' ' ' | sed 's/ $//')

# État de l'index derrière chaque jambe surch : SURCH_IDMAP_DISK n'agit que sur
# un index ROUVERT depuis son dossier de données (redémarrage, restauration).
c_index_state() {
  [ "$DRY" = "1" ] && return 0
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg leg "$1" --arg c "$2" --arg state "$3" \
    '{t:$t, leg:$leg, container:$c, index_state:$state}' >> "$OUT/surch-index-state.jsonl"
}

c_write_surch_env_report() {
  local applied='{}' kv
  surch_env_args
  local -a paires=()
  for kv in "${SURCH_RUN_ENV[@]}"; do
    case "$kv" in -e|--env-file) continue ;; SURCH_S3_*) continue ;; SURCH_*=*|RUST_LOG=*) paires+=("$kv") ;; esac
  done
  applied=$(printf '%s\n' "${paires[@]}" | jq -R 'capture("^(?<k>[^=]+)=(?<v>.*)$")' | jq -s 'map({(.k): .v}) | add // {}')
  local states='[]' reopen=null
  [ -s "$OUT/surch-index-state.jsonl" ] && states=$(jq -sc '.' "$OUT/surch-index-state.jsonl" 2>/dev/null || echo '[]')
  [ -s "$OUT/surch-index-reopen.json" ] && reopen=$(jq -c '{status, legs_checked, legs_ok, flagged_legs, evidence:"surch-index-reopen.json"}' "$OUT/surch-index-reopen.json" 2>/dev/null || echo null)
  jq -n --argjson applied "$applied" --arg status "$SURCH_MANIFEST_STATUS" --argjson reopen "${reopen:-null}" \
    --arg manifestSha "$(sha256sum "$IN/manifest.json" 2>/dev/null | cut -d' ' -f1)" \
    --arg fromManifest "$(printf '%s\n' "${SURCH_MANIFEST_ENV[@]}" | cut -d= -f1 | tr '\n' ' ')" \
    --arg ignored "${SURCH_MANIFEST_IGNORED[*]}" --arg image "$SURCH_IMAGE" --argjson states "$states" \
    '{schema:"campaign-v1/surch-env", image_tag:$image,
      source:"manifest.json .surch.env.values (single manifest input with the image digest)",
      manifest_sha256:(if $manifestSha == "" then null else $manifestSha end), manifest_env_status:$status,
      applied_to_every_surch_container:$applied,
      from_manifest:($fromManifest | split(" ") | map(select(length > 0))),
      runner_wiring:["SURCH_HOST","SURCH_PORT","SURCH_DATA_DIR"],
      ignored_from_manifest:($ignored | split(" ") | map(select(length > 0))),
      unset_required:["SURCH_FUZZY_UNION*","SURCH_ORDERED_SORT*","SURCH_SOURCE_FETCH_PROFILE*"],
      s3_keys:"env file (mode 600), names only, never recorded",
      index_state_per_leg:$states,
      index_reopen_check:$reopen,
      memory_source:"cgroup v2 memory.stat of each container (anon, file, pgmajfault: sampler.sh every 2 s, cgroup_mem before and after each leg); surch prefix gauges (surch_index_prefix_postings_bytes) read 0 with SURCH_PREFIX_DISK=1 and are not used",
      note:"SURCH_IDMAP_DISK and SURCH_PREFIX_DISK act only on an index reopened from its data dir (cold start, squeeze step, restore); ingest and parity run on the freshly indexed container"}' \
    > "$OUT/surch-env.json" 2>/dev/null || log "surch-env.json non écrit"
}

# ---- bundle 19 : contraintes de la VM C sur l'image M3 (508ff2a) -------------
# (1) Ligne de réouverture. L'image journalise, pour chaque index ROUVERT depuis
#     /data, « index reopened … prefix_postings_on_disk=<b> id_maps_on_disk=<b> »
#     (cible surch_api, niveau info ; RUST_LOG=warn,surch_api=info vient du
#     manifeste). Relevée sur chaque conteneur surch rouvert ou restauré : une
#     ligne absente ou fausse est SIGNALÉE (surch-index-reopen.json, contrôle
#     G0 rapporté par verdict.mjs), jamais bloquante.
C_REOPEN_MESSAGE='index reopened'
c_reopen_check() {
  [ "$DRY" = "1" ] && return 0
  local leg=$1 container=$2 dir=$OUT/surch-logs raw n=0 t_ppd=0 t_idm=0 ppd=null idm=null status lus=true lignes=0
  mkdir -p "$dir"
  raw=$dir/.$leg.raw
  if timeout 120 docker logs "$container" > "$raw" 2>&1; then
    # Codes ANSI du formateur `tracing` retirés ; seules les lignes de
    # réouverture sont gardées (aucune autre ligne du journal n'est archivée).
    sed 's/\x1b\[[0-9;]*m//g' "$raw" | grep -F "$C_REOPEN_MESSAGE" > "$dir/$leg.reopen.txt" || true
    lignes=$(wc -l < "$raw" 2>/dev/null || echo 0)
  else
    lus=false
    : > "$dir/$leg.reopen.txt"
  fi
  rm -f "$raw"
  n=$(wc -l < "$dir/$leg.reopen.txt" 2>/dev/null || echo 0)
  if [ "$lus" != true ]; then
    status=unreadable
  elif [ "$n" -eq 0 ]; then
    status=absent
  else
    t_ppd=$(grep -c 'prefix_postings_on_disk=true' "$dir/$leg.reopen.txt" || true)
    t_idm=$(grep -c 'id_maps_on_disk=true' "$dir/$leg.reopen.txt" || true)
    ppd=$(grep -o 'prefix_postings_on_disk=[a-z]*' "$dir/$leg.reopen.txt" | tail -1 | cut -d= -f2 || true)
    idm=$(grep -o 'id_maps_on_disk=[a-z]*' "$dir/$leg.reopen.txt" | tail -1 | cut -d= -f2 || true)
    case "$ppd" in true|false) ;; *) ppd=null ;; esac
    case "$idm" in true|false) ;; *) idm=null ;; esac
    if [ "${t_ppd:-0}" -eq "$n" ] && [ "${t_idm:-0}" -eq "$n" ]; then status=ok; else status=mismatch; fi
  fi
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg leg "$leg" --arg c "$container" --arg status "$status" \
    --argjson n "$n" --argjson tppd "${t_ppd:-0}" --argjson tidm "${t_idm:-0}" --argjson ppd "$ppd" --argjson idm "$idm" \
    --argjson lignes "${lignes:-0}" \
    '{t:$t, leg:$leg, container:$c, status:$status, reopen_lines:$n,
      lines_prefix_postings_on_disk_true:$tppd, lines_id_maps_on_disk_true:$tidm,
      last:{prefix_postings_on_disk:$ppd, id_maps_on_disk:$idm}, log_lines_read:$lignes,
      evidence:("surch-logs/" + $leg + ".reopen.txt")}' >> "$OUT/surch-index-reopen.jsonl"
  if [ "$status" = ok ]; then
    log "réouverture $leg ($container) : $n ligne(s) « $C_REOPEN_MESSAGE », prefix_postings_on_disk=true id_maps_on_disk=true"
  else
    log "ATTENTION réouverture $leg ($container) : $status ($n ligne(s), prefix_postings_on_disk=$ppd id_maps_on_disk=$idm) — signalé, la course continue"
  fi
  return 0
}

c_write_reopen_report() {
  [ "$DRY" = "1" ] && return 0
  local legs='[]' rust_log='' kv
  for kv in "${SURCH_MANIFEST_ENV[@]}"; do case "$kv" in RUST_LOG=*) rust_log=${kv#RUST_LOG=} ;; esac; done
  [ -s "$OUT/surch-index-reopen.jsonl" ] && legs=$(jq -sc '.' "$OUT/surch-index-reopen.jsonl" 2>/dev/null || echo '[]')
  jq -n --argjson legs "$legs" --arg rl "$rust_log" \
    '{schema:"campaign-v1/surch-index-reopen",
      expected:{message:"index reopened", prefix_postings_on_disk:true, id_maps_on_disk:true,
        source:"surch 508ff2a crates/surch-api/src/state.rs (tracing::info!, target surch_api), one line per index opened from its data dir"},
      rust_log:(if $rl == "" then null else $rl end),
      legs:$legs, legs_checked:($legs | length), legs_ok:([$legs[] | select(.status == "ok")] | length),
      flagged_legs:[$legs[] | select(.status != "ok") | .leg],
      status:(if ($legs | length) == 0 then "not_run" elif all($legs[]; .status == "ok") then "ok" else "flagged" end),
      rule:"fail-soft: every surch container reopened from /data (service-cap leg, squeeze step, service restart before the snapshot, restore) must log the line with both flags true; a missing or false line is flagged here and reported by verdict.mjs (G0, not gating), the run goes on"}' \
    > "$OUT/surch-index-reopen.json" 2>/dev/null || log "surch-index-reopen.json non écrit"
}

# (2) Lecture seule. Une écriture sur un index rouvert reconstruit tout l'index
#     (`rebuild_index`, OOM à 4608 en 28,9 M sur toutes les images) : après la
#     restauration, ni écriture, ni `_refresh`, ni `_settings`, ni snapshot, ni
#     SLM. Trois preuves : (a) le snapshot (sur bench-surch, jamais sur l'index
#     restauré) précède la restauration, un snapshot demandé APRÈS est refusé ;
#     (b) l'empreinte des fichiers du volume (taille, mtime ns, inode, chemin,
#     lue en lecture seule par l'image utilitaire du bundle) est la même avant
#     et après chaque jambe de lecture (charge, paliers, charge et parité
#     restaurées) ; (c) les requêtes que le backend envoie à l'index restauré
#     (relevé du proxy de la parité restaurée) sont toutes des lectures. Le
#     corpus du pilote est contrôlé avant la course (corpus-guard.mjs). Écart =
#     signalé (surch-readonly.json, G0 rapporté), jamais bloquant.
C_RESTORE_STARTED=0
declare -A C_FP_BEFORE=()

# `c_volume_fp <volume> <fichier>` : liste triée « taille|mtime|inode|chemin »
# de chaque fichier du volume ; 1 si illisible.
c_volume_fp() {
  local volume=$1 f=$2
  timeout 300 docker run --rm --pull=never --network none -v "$volume:/data:ro" "$CHOWN_IMAGE" \
      find /data -type f -exec stat -c '%s|%y|%i|%n' {} + 2>/dev/null | sort > "$f.part" \
    && [ -s "$f.part" ] && mv "$f.part" "$f" && return 0
  rm -f "$f.part"
  return 1
}

c_fp_begin() {
  [ "$DRY" = "1" ] && return 0
  local leg=$1 volume=$2 dir=$OUT/surch-volume-fp
  mkdir -p "$dir"
  C_FP_BEFORE[$leg]=''
  if c_volume_fp "$volume" "$dir/$leg.before.txt"; then
    C_FP_BEFORE[$leg]=$dir/$leg.before.txt
  else
    log "empreinte du volume $volume illisible avant $leg"
  fi
  return 0
}

c_fp_end() {
  [ "$DRY" = "1" ] && return 0
  local leg=$1 volume=$2 dir=$OUT/surch-volume-fp before after status=unreadable unchanged=null changed=0 nb=0 na=0 sb='' sa=''
  before=${C_FP_BEFORE[$leg]:-}
  after=$dir/$leg.after.txt
  if [ -n "$before" ] && [ -s "$before" ] && c_volume_fp "$volume" "$after"; then
    nb=$(wc -l < "$before"); na=$(wc -l < "$after")
    sb=$(sha256sum "$before" | cut -d' ' -f1); sa=$(sha256sum "$after" | cut -d' ' -f1)
    if cmp -s "$before" "$after"; then
      status=ok; unchanged=true
      rm -f "$after"
    else
      status=changed; unchanged=false
      comm -3 "$before" "$after" > "$dir/$leg.diff.txt" 2>/dev/null || true
      changed=$(wc -l < "$dir/$leg.diff.txt" 2>/dev/null || echo 0)
    fi
  fi
  jq -nc --arg t "$(date -u +%FT%TZ)" --arg leg "$leg" --arg volume "$volume" --arg status "$status" \
    --argjson unchanged "$unchanged" --argjson nb "$nb" --argjson na "$na" --argjson changed "${changed:-0}" \
    --arg sb "$sb" --arg sa "$sa" \
    '{t:$t, kind:"volume", leg:$leg, volume:$volume, status:$status, unchanged:$unchanged,
      files_before:$nb, files_after:$na, changed_lines:$changed,
      sha256_before:(if $sb == "" then null else $sb end), sha256_after:(if $sa == "" then null else $sa end),
      evidence:("surch-volume-fp/" + $leg + ".before.txt")}' >> "$OUT/surch-readonly.jsonl"
  if [ "$status" = ok ]; then
    log "lecture seule $leg : volume $volume inchangé ($nb fichiers)"
  else
    log "ATTENTION lecture seule $leg : volume $volume $status ($changed ligne(s) d'écart, voir surch-volume-fp/$leg.diff.txt) — signalé, la course continue"
  fi
  return 0
}

# Relevé du proxy d'une pile backend (méthodes, chemins, longueurs des clauses
# `prefix`), lu DANS le conteneur proxy avant `ext-down`. Appelé par
# parity_full_run et restored_parity_run (run-b.sh) quand run-c le définit.
run_c_proxy_hook() {
  [ "$DRY" = "1" ] && return 0
  local label=$1 side=$2 dir=$OUT/proxy-stats f
  mkdir -p "$dir"
  f=$dir/$label-$side.json
  if timeout 60 docker exec "engine-bench-ext-$side-proxy" curl -fsS "http://localhost:9200/__bench_proxy/stats" > "$f.part" 2>/dev/null \
     && jq -e '.schema == "bench.engine-proxy.v1"' "$f.part" > /dev/null 2>&1; then
    mv "$f.part" "$f"
    log "proxy $side ($label) : $(jq -r '.totals.exchanges' "$f" 2>/dev/null) échange(s), préfixes $(jq -c '.prefixes // {}' "$f" 2>/dev/null)"
  else
    rm -f "$f.part"
    log "proxy $side ($label) : relevé illisible"
  fi
  return 0
}

# Le snapshot de la bibliothèque, refusé une fois la restauration commencée ;
# la restauration lève le drapeau AVANT de toucher au conteneur restauré.
eval "$(declare -f snapshot_surch | sed '1s/^snapshot_surch/lib_snapshot_surch/')"
snapshot_surch() {
  if [ "$C_RESTORE_STARTED" = 1 ]; then
    log "ATTENTION snapshot refusé : la restauration a commencé (aucun snapshot après restauration sur la VM C)"
    [ "$DRY" = "1" ] || jq -nc --arg t "$(date -u +%FT%TZ)" '{t:$t, kind:"snapshot_refused_after_restore"}' >> "$OUT/surch-readonly.jsonl"
    return 0
  fi
  lib_snapshot_surch "$@"
}
eval "$(declare -f restore_surch | sed '1s/^restore_surch/lib_restore_surch/')"
restore_surch() {
  C_RESTORE_STARTED=1
  lib_restore_surch "$@"
}

# Audit d'un relevé de proxy : requêtes qui ne sont pas des lectures.
C_PROXY_AUDIT_JQ='
  def lecture: (.method == "GET" or .method == "HEAD")
    or (.method == "POST" and (.path | test("(^|/)(_search|_msearch|_count|_mget)(/|\\?|$)")))
    or (.method == "DELETE" and (.path | test("(^|/)(_search/scroll|_pit)(/|\\?|$)")));
  def interdit: .path | test("(^|/)(_refresh|_snapshot|_slm|_bulk|_forcemerge|_flush|_settings)(/|\\?|$)");
  {exchanges:.totals.exchanges, dropped:(.dropped // 0),
   requests:[.byPath[]? | {method, path, n}],
   non_read:[.byPath[]? | select((lecture | not) or interdit) | {method, path, n}]}'

c_write_readonly_report() {
  [ "$DRY" = "1" ] && return 0
  local legs='[]' proxy=null order=null f
  [ -s "$OUT/surch-readonly.jsonl" ] && legs=$(jq -sc '.' "$OUT/surch-readonly.jsonl" 2>/dev/null || echo '[]')
  f=$OUT/proxy-stats/restored-parity-surch.json
  [ -s "$f" ] && proxy=$(jq -c "$C_PROXY_AUDIT_JQ" "$f" 2>/dev/null || echo null)
  [ -s "$OUT/phases.ndjson" ] && order=$(jq -sc '[.[].phase] as $p | ($p | indices("surch-snapshot")) as $s | ($p | indices("surch-restore")) as $r
      | {snapshot_phase_index:($s[0] // null), restore_phase_index:($r[0] // null),
         snapshot_before_restore:(if ($s | length) == 0 or ($r | length) == 0 then null else ($s[0] < $r[0]) end),
         snapshot_after_restore:(if ($r | length) == 0 then false else any($s[]; . > $r[0]) end)}' "$OUT/phases.ndjson" 2>/dev/null || echo null)
  jq -n --argjson legs "$legs" --argjson proxy "${proxy:-null}" --argjson order "${order:-null}" \
    '($legs | map(select(.kind == "volume"))) as $vol
     | ($legs | map(select(.kind == "snapshot_refused_after_restore"))) as $refus
     | {schema:"campaign-v1/surch-readonly",
        rule:"after the restore: no write, _refresh, _settings, snapshot or SLM against the surch index; read-only legs never change the data dir (no rebuild); fail-soft: a deviation is flagged here and reported by verdict.mjs (G0, not gating)",
        order:$order, snapshot_refused_after_restore:($refus | length),
        volume_legs:$vol, volume_legs_ok:([$vol[] | select(.status == "ok")] | length),
        restored_parity_proxy:$proxy,
        runner_calls_after_restore:["POST <index>/_search (warm-up, first query)", "GET <index>/_count", "GET _stats/request_cache", "GET _prometheus_metrics", "driver: POST _search, _msearch, _search?scroll, DELETE _search/scroll (load-corpus.json, corpus-guard.json)"],
        flagged:([$vol[] | select(.status != "ok") | ("volume " + .leg + ": " + .status)]
                 + (if ($refus | length) > 0 then ["snapshot requested after the restore (refused)"] else [] end)
                 + (if $order == null or $order.snapshot_after_restore == true or $order.snapshot_before_restore == false then ["phase order: snapshot not strictly before the restore"] else [] end)
                 + (if $proxy == null then ["restored parity: proxy record missing"] elif ($proxy.non_read | length) > 0 then ["restored parity: non-read requests " + ($proxy.non_read | map(.method + " " + .path) | join(", "))] else [] end))}
     | . + {status:(if ($vol | length) == 0 and $proxy == null then "not_run" elif (.flagged | length) == 0 then "ok" else "flagged" end)}' \
    > "$OUT/surch-readonly.json" 2>/dev/null || log "surch-readonly.json non écrit"
}

# Longueurs de préfixe VUES par les proxies (parité, parité restaurée) contre
# les bornes de corpus-guard.json : ce que le backend a réellement envoyé.
c_write_observed_prefixes() {
  [ "$DRY" = "1" ] && return 0
  local sources='[]' f bornes
  bornes=$(jq -c '.bounds // {}' "$OUT/corpus-guard.json" 2>/dev/null || echo '{"DATE_NAISSANCE":{"min":4,"max":6},"DATE_DECES":{"min":4,"max":6}}')
  for f in "$OUT"/proxy-stats/*.json; do
    [ -s "$f" ] || continue
    sources=$(jq -c --arg label "$(basename "$f" .json)" --slurpfile s "$f" '. + [{label:$label, prefixes:($s[0].prefixes // null)}]' <<<"$sources" 2>/dev/null || echo "$sources")
  done
  jq -n --argjson sources "$sources" --argjson bornes "$bornes" \
    '[$sources[] | .label as $l | (.prefixes // {}) | to_entries[] | .key as $champ | select($bornes[$champ] != null)
       | .value | to_entries[] | select((.key | tonumber) < $bornes[$champ].min or (.key | tonumber) > $bornes[$champ].max)
       | {source:$l, field:$champ, length:(.key | tonumber), n:.value}] as $hors
     | {schema:"campaign-v1/corpus-guard-observed", bounds:$bornes, sources:$sources, out_of_bounds:$hors,
        status:(if ($sources | length) == 0 then "not_run" elif ($hors | length) == 0 then "ok" else "flagged" end),
        rule:"prefix clause lengths the backends really sent to the engines (proxy records), against index_prefixes bounds; fail-soft, reported by verdict.mjs (G0, not gating)"}' \
    > "$OUT/corpus-guard-observed.json" 2>/dev/null || log "corpus-guard-observed.json non écrit"
}

# (3) Corpus rejoués (avant toute mesure) : préfixes de date dans les bornes
#     `index_prefixes` et lecture seule (corpus-guard.mjs). Violation = arrêt :
#     rejouer un préfixe de 3 ou 7 caractères tuerait surch à 28,9 M.
c_corpus_guard() {
  if [ "$DRY" = "1" ]; then
    log "DRY garde des corpus : load-corpus.json, $(basename "$REPLAY_FIXTURE"), cas de parité (cas.mjs) — préfixes de date 4 à 6, lecture seule"
    return 0
  fi
  local rc=0
  timeout 300 node "$C/corpus-guard.mjs" --es-corpus "$LOAD" --es-corpus "$REPLAY_FIXTURE" \
      --cas "$ENGINE_BENCH/cas.mjs" --mapping "$MAPPING" --out "$OUT/corpus-guard.json" >&2 || rc=$?
  case "$rc" in
    0) log "garde des corpus : préfixes de date dans les bornes, corpus moteur en lecture seule (corpus-guard.json)" ;;
    1) die "garde des corpus : préfixe de date hors bornes ou requête non lecture (corpus-guard.json) — rien n'est rejoué" ;;
    *) die "garde des corpus illisible (rc=$rc) : corpus, cas de parité ou mapping manquant (corpus-guard.json)" ;;
  esac
}

# ---- protocole de cache (plancher valide) ------------------------------------
engines_running() {
  local n out=''
  for n in "$ES_NAME" "$SURCH_NAME" "$RESTORED_NAME"; do
    [ "$(docker inspect -f '{{.State.Running}}' "$n" 2>/dev/null || echo absent)" = true ] && out="$out $n"
  done
  printf '%s\n' "${out# }"
}

stop_all_engines() {
  local n
  for n in "$ES_NAME" "$SURCH_NAME" "$RESTORED_NAME"; do
    if [ "$(docker inspect -f '{{.State.Running}}' "$n" 2>/dev/null || echo absent)" = true ]; then
      stop_engine "$n"
    fi
  done
}

# `cgroup_mem <conteneur>` : JSON relu dans le cgroup v2 du conteneur (octets ;
# `pgmajfault` : compteur cumulé de défauts majeurs depuis la création du
# cgroup), `null` si le cgroup est introuvable. Bundle 19 (image M3) : les
# jauges de préfixes de surch lisent 0 en mode disque, la mémoire se lit ICI
# (anon, file, pgmajfault) et dans sampler.ndjson, jamais dans les métriques.
cgroup_mem() {
  local id dir stat
  id=$(docker inspect -f '{{.Id}}' "$1" 2>/dev/null) || { printf 'null\n'; return 0; }
  dir=$(find /sys/fs/cgroup -maxdepth 3 -name "docker-$id.scope" -print -quit 2>/dev/null || true)
  [ -n "$dir" ] && [ -r "$dir/memory.stat" ] || { printf 'null\n'; return 0; }
  stat=$(awk '$1 ~ /^(anon|file|file_mapped|active_file|inactive_file|pgmajfault|workingset_refault_file)$/ {printf "%s=%s ", $1, $2}' "$dir/memory.stat" 2>/dev/null || true)
  jq -nc --arg stat "$stat" \
    --arg current "$(head -1 "$dir/memory.current" 2>/dev/null || echo)" \
    --arg peak "$(head -1 "$dir/memory.peak" 2>/dev/null || echo)" \
    --arg max "$(head -1 "$dir/memory.max" 2>/dev/null || echo)" \
    --arg oom "$(awk '$1 == "oom_kill" {print $2}' "$dir/memory.events" 2>/dev/null || echo)" \
    '($stat | split(" ") | map(select(length > 0) | split("=") | {(.[0]): (.[1] | tonumber? // null)}) | add // {}) as $s
     | {memory_current:($current | tonumber? // null), memory_peak:($peak | tonumber? // null), memory_max:$max,
        anon:($s.anon // null), file:($s.file // null), file_mapped:($s.file_mapped // null),
        active_file:($s.active_file // null), inactive_file:($s.inactive_file // null),
        pgmajfault:($s.pgmajfault // null), workingset_refault_file:($s.workingset_refault_file // null),
        oom_kill:($oom | tonumber? // null)}'
}

# `c_cold_start <es|surch> <cap_mib> <libellé>` : tous les moteurs arrêtés,
# cache vidé, conteneur NEUF au cap demandé (ES : tas = cap/2). Rend C_READY
# (0 prêt, 1 délai, 2 OOM au démarrage, 3 mort, 9 refusé par docker), C_DROP
# (true/false) et C_RUNNING_AT_DROP (moteurs encore en marche au vidage).
c_cold_start() {
  local moteur=$1 cap=$2 label=$3 name url
  if [ "$moteur" = es ]; then name=$ES_NAME; url=$ES_URL; else name=$SURCH_NAME; url=$SURCH_URL; fi
  stop_all_engines
  C_RUNNING_AT_DROP=$(engines_running)
  drop_caches "$label"
  C_DROP=${DROP_APPLIED:-false}
  C_DROP_SIM=${DROP_SIMULATED:-false}
  transition_begin restart "$name" "$label"
  C_READY=9
  if squeeze_start_capped "$moteur" "$cap"; then
    C_READY=0
    squeeze_wait_ready "$name" "$url" "$T_READY" || C_READY=$?
  fi
  transition_end restart "$name"
  if [ "$C_READY" = 0 ]; then
    record_caps "$name" "$name-$label"
    [ "$moteur" = surch ] && surch_conditions_record "$name"
  fi
  log "démarrage à froid $name ($label, ${cap} MiB) : vidage $C_DROP, moteurs en marche au vidage [${C_RUNNING_AT_DROP}], état $C_READY"
  return 0
}

c_cache_json() {
  # c_cache_json <avant> <après> : preuve que le cache de pages est compté au
  # conteneur neuf (file du cgroup en hausse pendant la charge).
  jq -nc --argjson drop "${C_DROP:-false}" --argjson sim "${C_DROP_SIM:-false}" --arg running "${C_RUNNING_AT_DROP:-}" \
    --argjson before "${1:-null}" --argjson after "${2:-null}" --argjson ready "${C_READY:-9}" \
    '{drop_applied:$drop, drop_simulated:$sim, stop_before_drop:true,
      engines_running_at_drop:($running | split(" ") | map(select(length > 0))),
      fresh_container:true, ready_state:$ready, cgroup_before_load:$before, cgroup_after_load:$after,
      file_growth_bytes:(if ($before.file | type) == "number" and ($after.file | type) == "number" then $after.file - $before.file else null end),
      pgmajfault_delta:(if ($before.pgmajfault | type) == "number" and ($after.pgmajfault | type) == "number" then ($after.pgmajfault - $before.pgmajfault) else null end),
      charged:(if ($before.file | type) == "number" and ($after.file | type) == "number" then $after.file > $before.file else null end)}'
}

# ---- jambe de charge : un round par invocation, fusion ----------------------
# `c_load_leg <moteur> <url> <index> <out> <rounds> <jambe>` : C_LEG_STATUS
# pass | slow (plafond de jambe atteint, délai du pilote) | fail (erreurs, OOM,
# rapport absent) | deadline (échéance du run) ; C_ROUND_S (médiane des rounds).
c_load_leg() {
  local moteur=$1 url=$2 index=$3 out=$4 rounds=$5 jambe=$6
  local base=${out%.json} probe=es k rc t0 wall left run_left leg_deadline status=pass erreurs oom complete
  local avant apres hits delta=null source capped
  case "$moteur" in surch*) probe=surch ;; esac
  rm -f "$out" "$base"-r[0-9]*.json "$base-rounds.json" "$base-rounds.jsonl"
  : > "$base-rounds.jsonl"
  leg_deadline=$(( $(date -u +%s) + T_LOAD ))
  avant=$(cache_hits "$url")
  [ "$probe" = surch ] && ordered_sort_snapshot "$url" "$jambe" before
  local -a faits=()
  for k in $(seq 1 "$rounds"); do
    left=$(( leg_deadline - $(date -u +%s) ))
    run_left=$(( RUN_DEADLINE_EPOCH - $(date -u +%s) - C_PACK_RESERVE_S ))
    capped=leg
    if [ "$run_left" -lt "$left" ]; then left=$run_left; capped=run; fi
    if [ "$left" -le 0 ]; then
      if [ "$capped" = run ]; then status=deadline; else status=slow; fi
      log "charge $jambe : plus de temps pour le round $k/$rounds (plafond $capped) → $status"
      break
    fi
    rc=0
    t0=$(date -u +%s)
    PASS_PROBE=$probe CACHE_ON_ROUND=0 timeout "$left" tsx "$DRIVER" \
        --url "$url" --replay "$LOAD" --index "$index" --out "$base-r$k.json" \
        --concurrency "$LOAD_CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds 1 \
        > "$OUT/run/$(basename "$base")-r$k.log" 2>&1 || rc=$?
    wall=$(( $(date -u +%s) - t0 ))
    erreurs=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$base-r$k.json" 2>/dev/null || echo null)
    [ -n "$erreurs" ] || erreurs=null
    oom=false
    case "$moteur" in
      es) oom=$(docker inspect -f '{{.State.OOMKilled}}' "$ES_NAME" 2>/dev/null || echo unknown) ;;
      surch) oom=$(docker inspect -f '{{.State.OOMKilled}}' "$SURCH_NAME" 2>/dev/null || echo unknown) ;;
      surch-restored) oom=$(docker inspect -f '{{.State.OOMKilled}}' "$RESTORED_NAME" 2>/dev/null || echo unknown) ;;
    esac
    complete=false
    if [ "$rc" = 124 ] || { [ "$rc" = 137 ] && [ "$oom" != true ]; }; then
      rm -f "$base-r$k.json"
      if [ "$capped" = run ]; then status=deadline; else status=slow; fi
    elif [ "$oom" = true ]; then
      status=fail
      [ -s "$base-r$k.json" ] && complete=true
    elif [ ! -s "$base-r$k.json" ] || [ "$erreurs" = null ]; then
      status=fail
    else
      complete=true
      [ "$erreurs" = 0 ] || status=fail
    fi
    [ "$complete" = true ] && faits+=("$base-r$k.json")
    jq -nc --argjson round "$k" --argjson rc "$rc" --argjson wall "$wall" --argjson timeout "$left" \
      --arg capped "$capped" --argjson errors "$(printf '%s' "$erreurs" | jq -c '. // null' 2>/dev/null || echo null)" \
      --arg oom "$oom" --argjson complete "$complete" --arg file "$(basename "$base-r$k.json")" \
      '{round:$round, rc:$rc, wall_s:$wall, timeout_s:$timeout, capped_by:$capped, errors:$errors,
        oom_killed:($oom == "true"), complete:$complete, file:(if $complete then $file else null end)}' >> "$base-rounds.jsonl"
    log "charge $jambe : round $k/$rounds rc=$rc ${wall}s erreurs=$erreurs OOM=$oom → $status"
    # Un délai, un OOM ou un rapport absent arrêtent la jambe ; des erreurs
    # seules non (le round est mesuré, la jambe est en échec).
    case "$status" in slow|deadline) break ;; esac
    [ "$oom" = true ] && break
    [ "$complete" = true ] || break
  done
  [ "$probe" = surch ] && ordered_sort_snapshot "$url" "$jambe" after
  apres=$(cache_hits "$url")
  if [ "$avant" != "null" ] && [ "$apres" != "null" ]; then delta=$(( apres - avant )); fi
  node "$C/load-merge.mjs" --out "$out" --summary "$base-rounds.json" --rounds-log "$base-rounds.jsonl" \
      --status "$status" --rounds-planned "$rounds" --leg-cap-s "$T_LOAD" "${faits[@]}" \
    || log "charge $jambe : aucun round complet, $(basename "$out") non écrit (voir $(basename "$base")-rounds.json)"
  rm -f "$base-rounds.jsonl"
  hits=$(jq -r '.driver_patch.pass_probe.measured_request_cache_hits // empty' "$out" 2>/dev/null || true)
  if [ -n "$hits" ] && [ "$hits" != null ]; then
    source="driver-pass-probe (passes mesurées seules, sommées sur les rounds)"
  else
    hits=$delta
    source="leg-delta-upper-bound (_stats/request_cache, CACHE_ON_ROUND=0, chauffes comprises)"
  fi
  jq -nc --arg leg "load-$index" --arg jambe "$jambe" --arg engine "$moteur" --argjson hits "$hits" \
    --argjson delta "$delta" --argjson rounds "${#faits[@]}" --arg source "$source" \
    '{leg:$leg, load_leg:$jambe, engine:$engine, measured:true, rounds:$rounds, request_cache_hits:$hits, leg_delta:$delta, source:$source}' \
    >> "$OUT/cache-stats.jsonl"
  C_LEG_STATUS=$status
  C_ROUND_S=$(jq -r '.round_wall_s_median // empty' "$base-rounds.json" 2>/dev/null || true)
  log "charge $jambe : ${#faits[@]}/$rounds round(s) complet(s), statut $status, round médian ${C_ROUND_S:-?}s"
}

# `c_service_leg <es|surch>` : jambe de charge au cap de service, à froid.
c_service_leg() {
  local moteur=$1 name url before after
  if [ "$moteur" = es ]; then name=$ES_NAME; url=$ES_URL; else name=$SURCH_NAME; url=$SURCH_URL; fi
  c_cold_start "$moteur" "${MEM_ENGINE%m}" "$moteur-load"
  if [ "$C_READY" != 0 ]; then
    log "jambe $moteur-load : le moteur ne démarre pas au cap de service (état $C_READY)"
    node "$C/load-merge.mjs" --out "$OUT/load-$moteur.json" --summary "$OUT/load-$moteur-rounds.json" \
      --status fail --rounds-planned "$ROUNDS" --leg-cap-s "$T_LOAD" || true
    C_LEG_STATUS=fail; C_ROUND_S=
  else
    [ "$moteur" = surch ] && c_index_state surch-load "$name" reopened
    record_count "$moteur" redemarre "$url" "$INDEX"
    [ "$moteur" = surch ] && c_fp_begin surch-load "$SURCH_VOLUME"
    warm_up "$url" "$INDEX"
    before=$(cgroup_mem "$name")
    c_load_leg "$moteur" "$url" "$INDEX" "$OUT/load-$moteur.json" "$ROUNDS" "$moteur-load"
    after=$(cgroup_mem "$name")
    record_count "$moteur" apres "$url" "$INDEX"
    [ "$moteur" = surch ] && c_fp_end surch-load "$SURCH_VOLUME"
  fi
  [ "$moteur" = surch ] && c_reopen_check surch-load "$name"
  printf -v "C_LEG_CACHE_$moteur" '%s' "$(c_cache_json "${before:-null}" "${after:-null}")"
  printf -v "C_LEG_STATUS_$moteur" '%s' "$C_LEG_STATUS"
  printf -v "C_ROUND_S_$moteur" '%s' "${C_ROUND_S:-}"
}

# ---- paliers d'étouffement, charge complète, cache compté --------------------
# `c_squeeze_step <moteur> <MiB> <délai_s> [plafonné]` : `plafonné`=1 quand le
# délai du pilote a été raccourci par l'échéance du run ; un délai dépassé est
# alors `deadline` (manque de temps), pas `slow` (le moteur n'a rien prouvé).
c_squeeze_step() {
  local moteur=$1 mib=$2 tmo=$3 plafonne=${4:-0} name url status=fail erreurs=null oom=false count_now=null before=null after=null rc2 start_s wall
  if [ "$moteur" = es ]; then name=$ES_NAME; url=$ES_URL; else name=$SURCH_NAME; url=$SURCH_URL; fi
  phase "squeeze-$moteur-$mib"
  transition_begin squeeze "$name" "squeeze-$moteur-$mib"
  start_s=$(date -u +%s)
  SQUEEZE_RESTARTED=1
  c_cold_start "$moteur" "$mib" "squeeze-$moteur-$mib"
  if [ "$C_READY" = 0 ]; then
    [ "$moteur" = surch ] && c_index_state "squeeze-surch-$mib" "$name" reopened
    count_now=$(count_of "$url" "$INDEX")
    if ! [[ "$count_now" =~ ^[0-9]+$ ]] || [ "$count_now" != "$EXPECT_COUNT" ]; then
      status=invalid
      log "étouffement $moteur : ${mib}MiB — _count=${count_now} après redémarrage (attendu $EXPECT_COUNT) : palier invalide"
    else
      [ "$moteur" = surch ] && c_fp_begin "squeeze-surch-$mib" "$SURCH_VOLUME"
      before=$(cgroup_mem "$name")
      [ "$moteur" = surch ] && ordered_sort_snapshot "$url" "surch-squeeze-$mib" before
      rc2=0
      PASS_PROBE=$moteur CACHE_ON_ROUND=0 timeout "$tmo" tsx "$DRIVER" \
          --url "$url" --replay "$LOAD" --index "$INDEX" --out "$OUT/squeeze-$moteur-$mib.json" \
          --concurrency "$LOAD_CONCURRENCY" --link-concurrency "$LINK_CONCURRENCY" --rounds 1 \
          > "$OUT/run/squeeze-$moteur-$mib.log" 2>&1 || rc2=$?
      [ "$moteur" = surch ] && ordered_sort_snapshot "$url" "surch-squeeze-$mib" after
      after=$(cgroup_mem "$name")
      erreurs=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$OUT/squeeze-$moteur-$mib.json" 2>/dev/null || echo null)
      [ -n "$erreurs" ] || erreurs=null
      oom=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo unknown)
      [ "$moteur" = surch ] && c_fp_end "squeeze-surch-$mib" "$SURCH_VOLUME"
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
    log "étouffement $moteur : ${mib}MiB — le moteur ne démarre pas (état $C_READY, OOMKilled=$oom)"
  fi
  wall=$(( $(date -u +%s) - start_s ))
  jq -nc --argjson cap "$mib" --argjson heap "$(( mib / 2 ))" --arg status "$status" \
    --argjson errors "$(printf '%s' "${erreurs:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
    --arg oom "$oom" --argjson wall "$wall" --argjson timeout "$tmo" \
    --argjson count "$(printf '%s' "${count_now:-null}" | jq -c '. // null' 2>/dev/null || echo null)" \
    --argjson expected "$EXPECT_COUNT" --argjson cache "$(c_cache_json "$before" "$after")" \
    --argjson capped "$plafonne" \
    '{cap_mib:$cap, heap_mib:$heap, status:$status, errors:$errors, oom_killed:($oom=="true"), wall_s:$wall,
      driver_timeout_s:$timeout, timeout_capped_by_deadline:($capped == 1), count:$count, expected:$expected,
      from:"squeeze", load:"full", cache:$cache}' \
    >> "$OUT/squeeze-$moteur.jsonl"
  log "étouffement $moteur ${mib}MiB → $status (erreurs ${erreurs:-?}, OOM $oom, _count ${count_now}, ${wall}s, vidage ${C_DROP:-?})"
  [ "$moteur" = surch ] && c_reopen_check "squeeze-surch-$mib" "$name"
  transition_end squeeze "$name"
  C_STEP_STATUS=$status
}

# `c_int <valeur>` : partie entière d'une durée (`503.5` → 503), 0 si illisible.
c_int() { local v=${1%%.*}; [[ "$v" =~ ^[0-9]+$ ]] && printf '%s\n' "$v" || printf '0\n'; }

# `c_ladder <es|surch> "<paliers>" <réserve_s> [sequential|bisect|bottom-first]` :
# la jambe de charge (cap de service) en tête, puis les paliers.
#   sequential   : descente palier par palier jusqu'au premier non-pass ;
#   bottom-first : bas de grille d'abord (surch : plancher local 1536-1792 MiB,
#                  ledger 12/08) ; « pass » = plancher au bas de grille en UN
#                  palier, sinon dichotomie au-dessus ;
#   bisect     : dichotomie sur la grille (ES) — la jambe au cap de service est
#                le « pass » de départ ; ~3 paliers encadrent un plancher sur 8
#                (la fenêtre ES de la VM C est courte, analysis-b). Le plancher
#                rendu est le plus bas « pass » et le palier de grille juste
#                dessous est testé en échec : même règle d'encadrement
#                (review-fix3 F3) qu'en descente.
# Avant chaque palier : temps restant (échéance − réserve) ≥ démarrage + 1,2 ×
# round médian + 120 s, sinon arrêt `deadline` ; le délai du pilote est
# raccourci à ce qui reste (palier `deadline` s'il expire alors, jamais `slow`).
c_ladder() {
  local moteur=$1 paliers=$2 reserve=$3 mode=${4:-sequential} leg_status round_s tmo mib stopped_by='' cap
  local jsonl=$OUT/squeeze-$moteur.jsonl report=$OUT/squeeze-$moteur.json left need_min step_tmo plafonne i lo hi n round_i
  : > "$jsonl"
  cap=${MEM_ENGINE%m}
  local v_status="C_LEG_STATUS_$moteur" v_round="C_ROUND_S_$moteur" v_cache="C_LEG_CACHE_$moteur"
  leg_status=${!v_status:-absent}
  round_s=${!v_round:-}
  local leg_json=$OUT/load-$moteur.json erreurs oom_leg
  erreurs=$(jq -r '((.search.all.errors // 0) + (.link.all.errors // 0))' "$leg_json" 2>/dev/null || echo null)
  [ -n "$erreurs" ] || erreurs=null
  oom_leg=$(jq -r '[.rounds[]? | .oom_killed] | any' "$OUT/load-$moteur-rounds.json" 2>/dev/null || echo false)
  jq -nc --argjson cap "$cap" --argjson heap "$(( cap / 2 ))" --arg status "$leg_status" \
    --argjson errors "$(printf '%s' "$erreurs" | jq -c '. // null' 2>/dev/null || echo null)" \
    --arg oom "$oom_leg" --argjson cache "${!v_cache:-null}" \
    --argjson rounds "$(jq -c '.rounds_completed // 0' "$OUT/load-$moteur-rounds.json" 2>/dev/null || echo 0)" \
    '{cap_mib:$cap, heap_mib:$heap, status:$status, errors:$errors, oom_killed:($oom == "true"), wall_s:null,
      driver_timeout_s:null, from:"load-leg", load:"full", rounds_completed:$rounds, cache:$cache}' >> "$jsonl"
  local -a grid=()
  if [ "$leg_status" != pass ]; then
    stopped_by="serve_cap_$leg_status"
    log "étouffement $moteur : jambe au cap de service « $leg_status » — pas de descente (plancher : aucun)"
  else
    # shellcheck disable=SC2086
    mapfile -t grid < <(printf '%s\n' $paliers | sed '/^$/d' | sort -rn)
  fi
  round_i=$(c_int "$round_s")
  if [ "$round_i" -gt 0 ]; then
    tmo=$(( round_i * C_SQUEEZE_FACTOR_PCT / 100 ))
  else
    tmo=$(( T_LOAD / ROUNDS ))
    round_i=$(( tmo * 2 / 5 ))
  fi
  [ "$tmo" -lt "$SQUEEZE_MIN_TIMEOUT_S" ] && tmo=$SQUEEZE_MIN_TIMEOUT_S
  need_min=$(( T_READY + round_i * 12 / 10 + 120 ))
  n=${#grid[@]}; lo=-1; hi=$n
  local -A statut=()
  local premier=1
  log "étouffement $moteur : grille [${grid[*]}] MiB, mode $mode, charge complète, délai ${tmo}s (round médian ${round_s:-?}s × ${C_SQUEEZE_FACTOR_PCT}%), minimum ${need_min}s par palier, réserve ${reserve}s"
  while [ -z "$stopped_by" ]; do
    if [ "$mode" = bisect ] || [ "$mode" = bottom-first ]; then
      [ $(( hi - lo )) -gt 1 ] || break
      if [ "$mode" = bottom-first ] && [ "$premier" = 1 ]; then i=$(( n - 1 )); else i=$(( (lo + hi) / 2 )); fi
      premier=0
    else
      i=$(( lo + 1 ))
      [ "$i" -lt "$n" ] || break
    fi
    mib=${grid[$i]}
    left=$(( RUN_DEADLINE_EPOCH - $(date -u +%s) - reserve ))
    if [ "$left" -lt "$need_min" ]; then
      log "étouffement $moteur : échéance trop proche pour ${mib}MiB (${left}s restants après réserve, ${need_min}s requis)"
      stopped_by=deadline
      break
    fi
    step_tmo=$tmo; plafonne=0
    if [ $(( left - T_READY - 60 )) -lt "$tmo" ]; then step_tmo=$(( left - T_READY - 60 )); plafonne=1; fi
    c_squeeze_step "$moteur" "$mib" "$step_tmo" "$plafonne"
    statut[$mib]=$C_STEP_STATUS
    case "$C_STEP_STATUS" in
      pass) lo=$i ;;
      fail|slow) hi=$i; [ "$mode" != sequential ] || stopped_by=$C_STEP_STATUS ;;
      *) stopped_by=$C_STEP_STATUS ;;
    esac
  done
  if [ -z "$stopped_by" ]; then
    if [ "$hi" -lt "$n" ]; then stopped_by=${statut[${grid[$hi]}]}; else stopped_by=grid_end; fi
  fi
  local ladder_json
  # shellcheck disable=SC2086
  ladder_json=$(printf '%s\n' "$cap" $2 | jq -R 'tonumber' | jq -s -c . 2>/dev/null || echo '[]')
  jq -s --arg engine "$moteur" --argjson ladder "$ladder_json" --arg stopped "$stopped_by" --arg mode "$mode" \
     --arg at "$(date -u +%FT%TZ)" --argjson tmo "$tmo" --arg pid "$C_PROTOCOL_ID" \
    '{schema:"campaign-v1/squeeze", engine:$engine, at:$at, ladder_mib:$ladder, mode:$mode,
      order_tested_mib:[.[] | select(.from == "squeeze") | .cap_mib],
      replay:"load-corpus.json (full load, 1 driver round per step)", load:"full", driver_timeout_s:$tmo, steps:.,
      floor_mib:([.[] | select(.status == "pass") | .cap_mib] | min // null),
      tested_min_mib:([.[].cap_mib] | min // null),
      stopped_by:$stopped,
      protocol_id:$pid,
      protocol:"run-c: before the service-cap load leg and before every step, all engines stopped, sync + drop_caches, fresh container on the same volume (new cgroup charged with its own page cache), ES heap = cap/2, _count re-read, full load corpus, timeout = 2.5 x median round (slow), shortened to the run deadline (deadline, never slow)",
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
  log "étouffement $moteur : plancher $(jq -r '.floor_mib // "aucun"' "$report" 2>/dev/null) MiB, arrêt : $stopped_by, paliers testés [$(jq -r '.order_tested_mib | join(" ")' "$report" 2>/dev/null)], vidage à chaque palier : $(jq -r '.cache_protocol.drop_applied_all' "$report" 2>/dev/null)"
}

# Relance de surch au cap de service (snapshot) après son échelle.
c_service_surch() {
  phase surch-service
  transition_begin restart "$SURCH_NAME" "cap de service $SURCH_NAME"
  surch_docker_run "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" "$MEM_ENGINE" >/dev/null
  wait_http "$SURCH_URL" "$SURCH_NAME" 300
  transition_end restart "$SURCH_NAME"
  record_caps "$SURCH_NAME" "$SURCH_NAME-service"
  surch_conditions_record "$SURCH_NAME"
  c_index_state surch-snapshot "$SURCH_NAME" reopened
  SQUEEZE_RESTARTED=0
}

# ---- préflight propre à la VM C ----------------------------------------------
c_preflight() {
  [ "$DRY" = "1" ] && return 0
  [ -s "$C/corpus-guard.mjs" ] || die "corpus-guard.mjs absent de $C (garde des corpus rejoués, bundle 19)"
  [ -s "$ENGINE_BENCH/cas.mjs" ] || die "cas.mjs absent de $ENGINE_BENCH (cas de parité, garde des préfixes de date)"
  if [ "$LOCAL" != "1" ] && [ "$(id -u)" != "0" ]; then
    die "VM C : root exigé (drop_caches à chaque palier, sinon le plancher ES n'est pas valide)"
  fi
  if [ ! -s "$IN/manifest.json" ]; then
    [ "$LOCAL" = "1" ] || die "manifeste absent : $IN/manifest.json (digest et env surch en sont l'unique entrée)"
    log "manifeste absent (--local) : env surch de base seulement"
    return 0
  fi
  case "$SURCH_MANIFEST_STATUS" in
    confirmed|confirmed\ *) ;;
    *) [ "$LOCAL" = "1" ] || die "env surch du manifeste non déclaré par bundle.sh --surch-env (statut « $SURCH_MANIFEST_STATUS »)" ;;
  esac
  [ -n "${SURCH_MANIFEST_IGNORED[*]}" ] && log "env du manifeste : noms laissés au câblage du runner ou non littéraux : ${SURCH_MANIFEST_IGNORED[*]}"
  log "env surch (manifeste, statut $SURCH_MANIFEST_STATUS) : $(printf '%s ' "${SURCH_MANIFEST_ENV[@]}")"
}

# ---- preuves : celles de la bibliothèque, plus l'env et le protocole --------
eval "$(declare -f collect_evidence | sed '1s/^collect_evidence/lib_collect_evidence/')"
collect_evidence() {
  lib_collect_evidence || log "collecte de la bibliothèque partielle"
  [ "$DRY" = "1" ] && return 0
  c_write_reopen_report || true
  c_write_readonly_report || true
  c_write_observed_prefixes || true
  c_write_surch_env_report || true
  {
    echo "role: c (run-c.sh, protocol $C_PROTOCOL_ID)"
    echo "surch env (manifest .surch.env, status $SURCH_MANIFEST_STATUS): $(printf '%s ' "${SURCH_MANIFEST_ENV[@]}")"
    echo "load legs: one driver invocation per round, merged by load-merge.mjs (median of per-round percentiles), leg cap ${T_LOAD}s"
    echo "ladders: es [$LADDER_ES] mode $ES_LADDER_MODE (last, deadline-bounded), surch [$LADDER_SURCH] mode $SURCH_LADDER_MODE; rounds $ROUNDS, restored rounds $RESTORED_ROUNDS"
    echo "guards (bundle 19): corpus-guard.json (date prefixes within index_prefixes 4-6, read-only engine corpora), surch-index-reopen.json ($(jq -r '.status' "$OUT/surch-index-reopen.json" 2>/dev/null || echo absent)), surch-readonly.json ($(jq -r '.status' "$OUT/surch-readonly.json" 2>/dev/null || echo absent)), corpus-guard-observed.json ($(jq -r '.status' "$OUT/corpus-guard-observed.json" 2>/dev/null || echo absent)); memory from cgroup memory.stat (anon, file, pgmajfault)"
  } >> "$OUT/versions.txt" 2>/dev/null || true
}

c_plan() {
  # --dry-run : le plan complet, échelles comprises, sans aucun conteneur.
  jq -nc --arg es "$LADDER_ES" --arg surch "$LADDER_SURCH" --argjson rounds "$ROUNDS" --argjson rr "$RESTORED_ROUNDS" \
    --argjson tload "$T_LOAD" --argjson deadline "$(( RUN_DEADLINE_EPOCH - $(date -u +%s) ))" --argjson esOn "$ES_LADDER_ON" --arg esMode "$ES_LADDER_MODE" --arg surchMode "$SURCH_LADDER_MODE" \
    --arg env "$(printf '%s ' "${SURCH_MANIFEST_ENV[@]}")" --arg image "$SURCH_IMAGE" \
    '{plan:{role:"c", image:$image, surch_env_from_manifest:($env | split(" ") | map(select(length > 0))),
      ladder_es:($es | split(" ") | map(select(length > 0) | tonumber)), ladder_es_enabled:($esOn == 1), ladder_es_mode:$esMode, ladder_surch_mode:$surchMode,
      ladder_surch:($surch | split(" ") | map(select(length > 0) | tonumber)),
      rounds:$rounds, restored_rounds:$rr, leg_cap_s:$tload, runner_deadline_s:$deadline}}' >> "$OUT/dry-run.txt"
}

# Recette (run-c.test.sh) : fonctions chargées, aucun piège ni déroulé.
if [ "${RUN_C_AS_LIB:-0}" = 1 ]; then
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
load_s3
write_surch_env
network_up
start_sampler
prepare_load
prepare_driver
c_corpus_guard
[ "$DRY" = "1" ] && c_plan
log "budgets : échéance runner $(( (RUN_DEADLINE_EPOCH - T0_EPOCH) / 60 )) min (RUN_MAX_S=${RUN_MAX_S}s moins ${C_BOOT_MARGIN_S}s de boot), jambe ${T_LOAD}s, réserve d'emballage ${C_PACK_RESERVE_S}s"

# --- ingest : ES seul, puis surch seul (P4) ----------------------------------
if phase_enabled ingest; then
  phase ingest
  if [ "$DRY" = "1" ]; then
    log "DRY ingest séquentiel : ES seul puis surch seul ($CONCURRENCY × $DOCS, --ingest-order sequential)"
  else
    start_es
    ingest_engine es "$ES_URL"
    record_count es avant "$ES_URL" "$INDEX"
    stop_engine "$ES_NAME"
    start_surch "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH"
    c_index_state ingest "$SURCH_NAME" fresh
    ingest_engine surch "$SURCH_URL"
    record_count surch avant "$SURCH_URL" "$INDEX"
    transition_begin start "$ES_NAME"
    run docker start "$ES_NAME"
    wait_http "$ES_URL" "$ES_NAME" 300
    transition_end start "$ES_NAME"
  fi
fi

if phase_enabled idle; then
  phase idle
  log "repos ${IDLE_S}s avant les mesures"
  [ "$DRY" = "1" ] || sleep "$IDLE_S"
fi

# --- parity : oracle + rejeu HTTP, surch sur l'index FRAIS -------------------
if phase_enabled parity; then
  phase parity
  if [ "$DRY" = "1" ]; then
    log "DRY oracle + témoins + piles externes + replay --local + isolation d'alias (proxy engine-bench-ext-<côté>-proxy)"
  else
    c_index_state parity "$SURCH_NAME" fresh
    parity_full_run
  fi
fi

# --- es-load : plancher ES valide, jambe au cap de service à froid ------------
if phase_enabled es-load; then
  phase es-load
  if [ "$DRY" = "1" ]; then
    log "DRY es-load : moteurs arrêtés, drop_caches, ES neuf 4608 MiB (tas 2304m), $ROUNDS round(s) d'une invocation chacun, plafond ${T_LOAD}s"
  else
    c_service_leg es
  fi
fi

# --- surch-load + échelle surch ------------------------------------------------
if phase_enabled surch-load; then
  phase surch-load
  if [ "$DRY" = "1" ]; then
    log "DRY surch-load : moteurs arrêtés, drop_caches, surch neuf 4608 MiB (index rouvert), $ROUNDS round(s)"
    for _mib in $LADDER_SURCH; do phase "squeeze-surch-$_mib"; log "DRY palier surch ${_mib} MiB : arrêt, drop_caches, conteneur neuf, charge complète"; done
    phase surch-service
  else
    c_service_leg surch
    c_ladder surch "$LADDER_SURCH" \
      $(( C_PACK_RESERVE_S + C_SNAP_EST_S + C_RESTORE_EST_S + RESTORED_ROUNDS * $(c_int "${C_ROUND_S_surch:-}") + C_RPARITY_EST_S )) \
      "$SURCH_LADDER_MODE"
    c_service_surch
  fi
fi

# --- snapshot, restauration, charge et parité restaurées ---------------------
if phase_enabled surch-snapshot; then
  if [ "$DRY" != "1" ] && [ "$(docker inspect -f '{{.State.Running}}' "$SURCH_NAME" 2>/dev/null || echo absent)" != true ]; then
    transition_begin start "$SURCH_NAME"; run docker start "$SURCH_NAME"; wait_http "$SURCH_URL" "$SURCH_NAME" 300; transition_end start "$SURCH_NAME"
  fi
  snapshot_surch
  # Conteneur relancé au cap de service par c_service_surch : sa ligne de
  # réouverture est relevée ici, après le snapshot (même conteneur).
  [ "$DRY" = "1" ] || c_reopen_check surch-service "$SURCH_NAME"
fi
# Bundle 19 : à partir d'ici, plus AUCUN snapshot (snapshot_surch le refuse) ;
# l'index restauré ne reçoit que des lectures (empreinte du volume, proxy).
if phase_enabled surch-restore; then
  restore_surch
  phase surch-restored-load
  if [ "$DRY" = "1" ]; then
    log "DRY surch-restored-load : $RESTORED_ROUNDS round(s), ES et surch arrêtés, empreinte du volume restauré avant/après"
  else
    c_index_state surch-restored-load "$RESTORED_NAME" restored
    for _n in "$ES_NAME" "$SURCH_NAME"; do
      [ "$(docker inspect -f '{{.State.Running}}' "$_n" 2>/dev/null || echo absent)" = true ] && stop_engine "$_n"
    done
    c_fp_begin surch-restored-load "$RESTORED_VOLUME"
    warm_up "$RESTORED_URL" "$RESTORED"
    c_load_leg surch-restored "$RESTORED_URL" "$RESTORED" "$OUT/load-surch-restored.json" "$RESTORED_ROUNDS" surch-restored-load
    c_fp_end surch-restored-load "$RESTORED_VOLUME"
    c_reopen_check surch-restored "$RESTORED_NAME"
  fi
fi
if phase_enabled restored-parity; then
  phase restored-parity
  if [ "$DRY" = "1" ]; then
    log "DRY restored-parity : replay --api sur la pile restaurée puis compare.mjs contre es-1, relevé du proxy (lectures seules)"
  else
    c_index_state restored-parity "$RESTORED_NAME" restored
    c_fp_begin restored-parity "$RESTORED_VOLUME"
    restored_parity_run
    c_fp_end restored-parity "$RESTORED_VOLUME"
  fi
fi

# --- échelle ES : en dernier, jusqu'à l'échéance moins l'emballage ------------
if phase_enabled es-squeeze; then
  phase es-squeeze
  if [ "$DRY" = "1" ]; then
    log "DRY échelle ES (activée : $ES_LADDER_ON, mode $ES_LADDER_MODE) : charge complète par palier, cache vidé et compté, arrêt au premier non-pass ou à l'échéance"
    if [ "$ES_LADDER_ON" = 1 ]; then
      for _mib in $LADDER_ES; do phase "squeeze-es-$_mib"; done
    fi
  else
    if [ "$ES_LADDER_ON" = 1 ]; then
      c_ladder es "$LADDER_ES" "$C_PACK_RESERVE_S" "$ES_LADDER_MODE"
    else
      c_ladder es "" "$C_PACK_RESERVE_S"
    fi
    stop_all_engines
  fi
fi

stop_sampler
finalize DONE
exit "$PACK_RC"
