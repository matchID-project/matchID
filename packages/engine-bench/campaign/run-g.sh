#!/usr/bin/env bash
# run-g.sh — CPU par requête réelle à enveloppe identique (campaign v1).
# Réutilise les étapes de chargement de E : snapshot de C en lecture seule
# avec repli sur ingestion surch, ingestion ES seule, mêmes volumes et corpus.
#
#   ./run-g.sh --dry-run | --check-expected | --local | --no-poweroff | --no-push
#   ./run-g.sh --phases=surch-restore,ingest,cpu --expect-count=N --corpus=<f> --scale=<l>
#
# G_ES_ENVELOPES="P1:2.5:8g:4g P2:2:4g:2g" (nom:CPU:mémoire:tas-ES).
# G_SURCH_ENVELOPES="P1:2.5:8g P2:2:4g P3:2:2g P1t:2.5:8g" (nom:CPU:mémoire).
# G_TIMEOUT_MS=120000, G_BUDGET_S=1800 par conteneur (démarrage compris),
# G_IDLE_S=30, G_PACK_RESERVE_S=900, RUN_MAX_G=21600 (RUN_MAX_S sur la VM).
# G_BODIES_FILE est livré sous inputs/private/realq. Aucun corps dans $OUT.
set -Eeuo pipefail
export LC_ALL=C
export HOME=${HOME:-/root}

G_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
G_ROLE=g
if [ "${RUN_J:-0}" = 1 ]; then G_ROLE=j
elif [ "${RUN_I:-0}" = 1 ]; then G_ROLE=i
elif [ "${RUN_H:-0}" = 1 ]; then G_ROLE=h
fi
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$G_ROLE}
EXPECTED_FILES=${EXPECTED_FILES:-$G_DIR/expected-files-$G_ROLE.txt}
RUN_MAX_S=${RUN_MAX_S:-${RUN_MAX_G:-21600}}
S3_PREFIX=${S3_PREFIX:-campaign-v1-g}

G_ARGS=("$@")
set --
RUN_E_AS_LIB=1
C_DEFER_INIT=1
# shellcheck source=run-e.sh
. "$G_DIR/run-e.sh"
unset C_DEFER_INIT
set -- "${G_ARGS[@]}"
unset G_ARGS

ROLE_TAG=$G_ROLE
RUNNER_TAG=run-$G_ROLE
C_PROTOCOL_ID=g-cpu-v1
if [ "$G_ROLE" = h ]; then C_PROTOCOL_ID=h-v1
elif [ "$G_ROLE" = i ]; then C_PROTOCOL_ID=i-parity-v1
elif [ "$G_ROLE" = j ]; then C_PROTOCOL_ID=j-v1
fi
G_BODIES_FILE=${G_BODIES_FILE:-$IN/private/realq/g-bodies.ndjson}
G_ES_ENVELOPES=${G_ES_ENVELOPES:-${G_ENVELOPES:-P1:2.5:8g:4g P2:2:4g:2g}}
G_SURCH_ENVELOPES=${G_SURCH_ENVELOPES:-${G_ENVELOPES:-P1:2.5:8g P2:2:4g P3:2:2g P1t:2.5:8g}}
G_TIMEOUT_MS=${G_TIMEOUT_MS:-120000}
G_BUDGET_S=${G_BUDGET_S:-1800}
G_IDLE_S=${G_IDLE_S:-30}
G_PACK_RESERVE_S=${G_PACK_RESERVE_S:-900}
CGROUP_ROOT=${CGROUP_ROOT:-/sys/fs/cgroup}
G_MARKER=DONE
if [ "$G_ROLE" = h ] || [ "$G_ROLE" = j ]; then
  # shellcheck source=h-runner.sh
  . "$G_DIR/h-runner.sh"
fi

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
    -h|--help) sed -n '2,/^set -Eeuo/p' "$0" | grep -v '^set -Eeuo' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf '[run-g] option inconnue (voir --help)\n' >&2; exit 2 ;;
  esac
done
for setting in G_TIMEOUT_MS G_BUDGET_S G_IDLE_S G_PACK_RESERVE_S; do
  [[ "${!setting}" =~ ^[1-9][0-9]{0,8}$ ]] || die "$setting doit être un entier positif"
done

g_parse_profiles() {
  local setting=$1 profile name cpus mem heap
  local -n profiles=$2
  local -A names=()
  read -r -a profiles <<< "${!setting}"
  [ "${#profiles[@]}" -gt 0 ] && [[ "${!setting}" != *$'\n'* ]] || die "$setting : liste vide ou multiligne"
  for profile in "${profiles[@]}"; do
    [[ "$profile" =~ ^[A-Za-z0-9_-]+:[0-9]+([.][0-9]+)?:[1-9][0-9]*[mg](:[1-9][0-9]*[mg])?$ ]] \
      || die "$setting : format nom:CPU:mémoire[:tas-ES] attendu"
    IFS=: read -r name cpus mem heap <<< "$profile"
    [ -z "${names[$name]:-}" ] || die "$setting : enveloppe en double"
    names[$name]=1
    if [ "$setting" = G_ES_ENVELOPES ]; then
      [[ "$name" != P3 && "$name" != P1t ]] || die "$setting : $name réservé à surch"
      [ -n "$heap" ] || die "$setting : tas ES exigé"
    else
      heap=
    fi
    awk -v c="$cpus" -v m="$mem" -v h="$heap" 'function mib(s){return (s+0)*(s ~ /g$/ ? 1024 : 1)}
      BEGIN {exit !(c > 0 && mib(h) < mib(m))}' || die "$setting : CPU positif et tas ES inférieur à la mémoire exigés"
  done
}
g_parse_profiles G_ES_ENVELOPES G_ES_PROFILES
g_parse_profiles G_SURCH_ENVELOPES G_SURCH_PROFILES
unset setting

g_cgroup() {
  local id dir
  id=$(docker inspect -f '{{.Id}}' "$1" 2>/dev/null) || return 1
  [ -n "$id" ] || return 1
  for dir in "$CGROUP_ROOT/system.slice/docker-$id.scope" "$CGROUP_ROOT/docker/$id"; do
    if [ -r "$dir/cpu.stat" ]; then printf '%s\n' "$dir"; return 0; fi
  done
  dir=$(find "$CGROUP_ROOT" -maxdepth 4 -name "docker-$id.scope" -print -quit 2>/dev/null || true)
  [ -n "$dir" ] && [ -r "$dir/cpu.stat" ] || return 1
  printf '%s\n' "$dir"
}

g_wait_ready() {
  local name=$1 url=$2 deadline=$3
  while [ "$(now_ms)" -lt "$deadline" ]; do
    if curl -fsS --max-time 2 "$url/_cluster/health?wait_for_status=yellow&timeout=1s" 2>/dev/null \
        | jq -e '.timed_out != true and (.status == "green" or .status == "yellow")' >/dev/null 2>&1; then
      return 0
    fi
    [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" = true ] || return 1
    sleep 1
  done
  return 1
}

g_leg() {
  local engine=$1 envelope=$2 cpus=$3 mem=$4 heap=$5 name url label
  local deadline ready_deadline remaining dir kv env_json=null
  local status=budget oom=null oom_count=null restarts=null peak=null
  local started_at stopped_at
  label="cpu-$envelope-$engine"
  phase "$label"
  started_at=$(date -u +%FT%T.%NZ)
  if [ "$engine" = es ]; then
    name=$ES_NAME; url=$ES_URL
  else
    name=$SURCH_NAME; url=$SURCH_URL; heap=
    # surch_env_args lit cette liste locale pour le seul conteneur de mesure.
    local -a inherited_env=("${SURCH_MANIFEST_ENV[@]}") SURCH_MANIFEST_ENV=()
    for kv in "${inherited_env[@]}"; do
      case "${kv%%=*}" in SURCH_SEARCH_THREADS|SURCH_SEARCH_QUEUE_CAPACITY|SURCH_SEARCH_QUEUE_BYTES) continue ;; esac
      SURCH_MANIFEST_ENV+=("$kv")
    done
    SURCH_MANIFEST_ENV+=(SURCH_SEARCH_QUEUE_CAPACITY=1000 SURCH_SEARCH_QUEUE_BYTES=104857600)
    if [ "$envelope" = P1t ]; then SURCH_MANIFEST_ENV+=(SURCH_SEARCH_THREADS=3); fi
  fi

    if [ "$DRY" = "1" ]; then
    drop_caches "$label"
    log "DRY $label : conteneur neuf --cpus=$cpus --memory=$mem --memory-swap=$mem (tas ES ${heap:--}), passe à froid, repos ${G_IDLE_S}s, chauffe puis 3 passes séquentielles, délai ${G_TIMEOUT_MS}ms, budget ${G_BUDGET_S}s"
    if { [ "$G_ROLE" = h ] || [ "$G_ROLE" = j ]; } && [ "$envelope" = P1 ]; then h_plan "$engine"; fi
    return 0
  fi

  stop_all_engines
  [ -z "$(engines_running)" ] || die "$label : un moteur tourne encore"
  deadline=$(( $(now_ms) + G_BUDGET_S * 1000 ))
  local run_deadline=$(( (RUN_DEADLINE_EPOCH - G_PACK_RESERVE_S) * 1000 ))
  if [ "$deadline" -gt "$run_deadline" ]; then deadline=$run_deadline; fi
  local meta=$RUN/$G_ROLE-measurement.json
  rm -f "$meta"
  DROP_APPLIED=false
  if [ "$(( deadline - $(now_ms) ))" -gt "$(( G_IDLE_S * 1000 ))" ]; then
    drop_caches "$label"
    [ "$DROP_APPLIED" = true ] || die "$label : drop_caches non appliqué"
    transition_begin start "$name" "$label"
    # Les journaux des moteurs peuvent citer les requêtes en cas d'erreur.
    local -a opts=("--cpus=$cpus" --log-driver=none --pull=never)
    status=start_failed
    if { [ "$engine" = es ] && es_docker_run "$mem" "$heap" "${opts[@]}"; } >/dev/null \
        || { [ "$engine" = surch ] && surch_docker_run "$name" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" "$mem" "${opts[@]}"; } >/dev/null; then
      ready_deadline=$(( $(now_ms) + T_READY * 1000 ))
      if [ "$ready_deadline" -gt "$deadline" ]; then ready_deadline=$deadline; fi
      status=not_ready
      if g_wait_ready "$name" "$url" "$ready_deadline"; then
        status=ready
      elif [ "$(now_ms)" -ge "$deadline" ]; then
        status=budget
      fi
    fi
    transition_end start "$name"
    dir=$(g_cgroup "$name") || dir=
    if [ "$status" = ready ]; then
      if [ "$G_ROLE" = j ] && [ "$engine" = surch ]; then
        c_index_state "cpu-$envelope" "$SURCH_NAME" reopened
        c_reopen_check "cpu-$envelope-surch" "$SURCH_NAME"
        surch_conditions_record "$SURCH_NAME"
      fi
      status=cgroup_unavailable
      if [ -n "$dir" ]; then
        remaining=$(( deadline - $(now_ms) ))
        status=budget
        if [ "$remaining" -gt 0 ]; then
          status=measurement_failed
          if timeout "$(( (remaining + 999) / 1000 + 2 ))" node "$G_DIR/g-cpu.mjs" measure "$G_BODIES_FILE" \
              "$OUT/$G_ROLE-cpu.jsonl" "$meta" "$engine" "$envelope" "$url" "$INDEX" "$dir" \
              "$(( G_IDLE_S * 1000 ))" "$G_TIMEOUT_MS" "$remaining" "$EXPECT_COUNT" "$G_ROLE"; then
            status=$(jq -r '.stop_reason' "$meta")
          fi
          if { [ "$G_ROLE" = h ] || [ "$G_ROLE" = j ]; } && [ "$envelope" = P1 ]; then
            case "$status" in
              complete|partial_coverage)
                if h_measure "$engine" "$url" "$dir" "$run_deadline"; then :
                elif [ "$status" = complete ]; then status=supplemental_measurement_incomplete
                fi ;;
            esac
          fi
        fi
      fi
      record_caps "$name" "$label"
    fi
    if [ -n "$dir" ]; then
      peak=$(head -1 "$dir/memory.peak" 2>/dev/null || echo null)
      [[ "$peak" =~ ^[0-9]+$ ]] || peak=null
      oom_count=$(awk '$1 == "oom_kill" {print $2}' "$dir/memory.events" 2>/dev/null) || oom_count=null
      [[ "$oom_count" =~ ^[0-9]+$ ]] || oom_count=null
    fi
    read -r oom restarts < <(docker inspect -f '{{.State.OOMKilled}} {{.RestartCount}}' "$name" 2>/dev/null || echo 'null null')
    case "$oom" in true|false) ;; *) oom=null ;; esac
    [[ "$restarts" =~ ^[0-9]+$ ]] || restarts=null
    if [ "$oom" = true ] || [ "${oom_count:-0}" -gt 0 ] 2>/dev/null; then
      status=oom
    fi
    if [ "$engine" = surch ]; then
      # Seules les variables de recherche sont publiées, jamais les clés S3.
      env_json=$(docker inspect -f '{{json .Config.Env}}' "$name" 2>/dev/null | jq -ce '
        map(capture("^(?<key>SURCH_SEARCH_(?:THREADS|QUEUE_CAPACITY|QUEUE_BYTES))=(?<value>.*)$")) | from_entries') || env_json=null
    fi
    stop_all_engines
  fi

  stopped_at=$(date -u +%FT%T.%NZ)
  [ -s "$meta" ] || printf '{}\n' > "$meta"
  jq -nc --slurpfile m "$meta" --arg engine "$engine" --arg envelope "$envelope" --arg cpus "$cpus" \
    --arg mem "$mem" --arg heap "$heap" --arg status "$status" --argjson oom "$oom" --argjson oom_count "$oom_count" \
    --argjson restarts "$restarts" --argjson peak "$peak" --argjson drop "$DROP_APPLIED" \
    --argjson idle "$G_IDLE_S" --argjson timeout "$G_TIMEOUT_MS" --argjson budget "$G_BUDGET_S" \
    --argjson simulated "${DROP_SIMULATED:-false}" --argjson env "$env_json" \
    --arg container "$name" --arg start "$started_at" --arg stop "$stopped_at" \
    '$m[0] + {engine:$engine, envelope:$envelope, cpus:($cpus|tonumber), memory:$mem, memory_swap:$mem,
               es_heap:($heap | select(length > 0) // null), env:$env,
               cpu_stop_reason:($m[0].stop_reason // $status), stop_reason:$status,
               container:$container, started_at:$start, stopped_at:$stop,
               oom_killed:$oom, oom_count:$oom_count,
               restarts:$restarts, memory_peak_bytes:([$m[0].memory_peak_bytes, $peak] | max),
               idle_s:$idle, request_timeout_ms:$timeout, budget_s:$budget,
               drop_caches_applied:$drop, drop_caches_simulated:($drop and $simulated)}' >> "$RUN/$G_ROLE-containers.jsonl"
  if [ "$status" = budget ]; then log "$label : arrêt sur budget"; else log "$label : $status"; fi
  if [ "$status" != complete ] || [ "$oom" = true ] || [ "${restarts:-null}" != 0 ]; then G_MARKER=PARTIAL; fi
}

g_cpu() {
  local i engine envelope cpus mem heap
  if [ "$DRY" != 1 ]; then
    : > "$OUT/$G_ROLE-cpu.jsonl"
    : > "$RUN/$G_ROLE-containers.jsonl"
  fi
  for ((i = 0; i < ${#G_ES_PROFILES[@]} || i < ${#G_SURCH_PROFILES[@]}; i++)); do
    for engine in es surch; do
      local -n profiles=G_${engine^^}_PROFILES
      [ -n "${profiles[i]:-}" ] || continue
      IFS=: read -r envelope cpus mem heap <<< "${profiles[i]}"
      g_leg "$engine" "$envelope" "$cpus" "$mem" "$heap"
    done
  done
  if [ "$DRY" != 1 ]; then
    if [ "$G_ROLE" = h ] || [ "$G_ROLE" = j ]; then h_finish
    else node "$G_DIR/g-cpu.mjs" summary "$G_BODIES_FILE" "$OUT/$G_ROLE-cpu.jsonl" "$RUN/$G_ROLE-containers.jsonl" "$OUT/$G_ROLE-summary.json" "$G_ROLE"
    fi
  fi
}

# Preuves du runner de base et du chargement partagé avec E.
collect_evidence() {
  lib_collect_evidence || log "collecte de la bibliothèque partielle"
  if { [ "$G_ROLE" = h ] || [ "$G_ROLE" = j ]; } && [ -f "$G_BODIES_FILE" ]; then
    if [ -n "$H_PRIVATE_DIR" ]; then h_finish; fi
    node "$G_DIR/h-report.mjs" "$G_BODIES_FILE" "$RUN/$G_ROLE-containers.jsonl" "$OUT" "$G_ROLE" \
      || log "Run ${G_ROLE^^} report unavailable"
  fi
  c_write_reopen_report || true
  c_write_surch_env_report || true
  printf 'role: %s (run-%s.sh, protocol %s); surch source: %s\n' "$G_ROLE" "$G_ROLE" "$C_PROTOCOL_ID" "$D_SURCH_SOURCE" >> "$OUT/versions.txt"
}

# Pas de rejeu privé dérivé : le fichier d'entrée reste sous inputs/private.
finalize() { lib_finalize "$@"; }

if [ "${RUN_G_AS_LIB:-0}" = 1 ]; then return 0; fi

PACK_RC=0
FINALIZED=0
trap 'on_error $LINENO' ERR
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap 'if [ "$G_ROLE" = h ]; then h_clean; fi; on_exit' EXIT

if [ "$CHECK_EXPECTED" = 1 ]; then
  n=$(missing_expected)
  log "fichiers attendus manquants : $n (liste $EXPECTED_FILES)"
  if [ "$n" = 0 ]; then exit 0; fi
  exit 1
fi

init_outputs
preflight
c_preflight
if [ "$DRY" != 1 ] && phase_enabled cpu; then
  [[ "$(realpath -- "$G_BODIES_FILE" 2>/dev/null)" != "$(realpath -- "$OUT")/"* ]] || die "G_BODIES_FILE doit rester hors des sorties"
  [ "$(stat -c %a "$G_BODIES_FILE" 2>/dev/null || true)" = 600 ] || die "G_BODIES_FILE doit être en mode 600"
  node "$G_DIR/g-cpu.mjs" check "$G_BODIES_FILE" || die "G_BODIES_FILE invalide"
  if [ "$G_ROLE" = h ]; then h_init; fi
fi

load_s3
write_surch_env
network_up
start_sampler
if phase_enabled surch-restore; then d_surch_restore; fi
if phase_enabled ingest; then e_ingest; fi
if phase_enabled cpu; then g_cpu; fi
stop_sampler
if [ "$G_MARKER" = PARTIAL ]; then
  if [ "$G_ROLE" = h ]; then REASON="one or more measured legs did not complete with valid evidence"
  else REASON="one or more CPU legs did not complete cleanly"
  fi
fi
finalize "$G_MARKER"
exit "$PACK_RC"
