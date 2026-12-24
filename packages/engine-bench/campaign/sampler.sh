#!/usr/bin/env bash
# sampler.sh — échantillonneur cgroup v2 de la campagne v1.
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B3), §0 (G0, P3).
#
#   ./sampler.sh --out /srv/bench/out            boucle toutes les 2 s
#   ./sampler.sh --out DIR --once                un seul passage (diagnostic)
#   ./sampler.sh --out DIR --interval 0.5 --ticks 20
#   ./sampler.sh --check sampler.ndjson          valide un fichier déjà écrit
#
# Une ligne NDJSON par conteneur et par passage, plus une ligne hôte. Les
# conteneurs retenus sont ceux dont le nom vérifie `--container-regex`
# (défaut `^(fairab-|bench-)` : les moteurs de fair-ab et ceux de run-b.sh).
# La boucle s'arrête sur le marqueur `$OUT/run/stop`, écrit par run-a.sh en fin
# de phase et par stop.sh en cas de coupure du minuteur.
#
# Contrat de lecture (memoire.mjs, B11) — ne pas renommer sans les deux côtés :
#   conteneur : kind, t, container, phase, mem_current, mem_peak, mem_max,
#               anon, file, shmem, kernel, oom, oom_kill, max_events,
#               psi_some_avg10, psi_full_avg10, cpu_usage_usec,
#               cpu_throttled_usec, cpuset, pgmajfault (compteur cumulé de
#               défauts majeurs de `memory.stat`, bundle 19 : avec l'image M3
#               en mode disque, la mémoire se lit dans `memory.stat` — anon,
#               file, pgmajfault — les jauges de préfixes de surch lisent 0)
#   hôte     : kind, t, phase, steal_ticks, steal_pct, mem_available_kib,
#               swap_used_kib, swap_free_kib
# Toutes les tailles sont en octets sauf les tailles hôte (KiB, telles que
# /proc/meminfo les donne) ; `anon` est le champ non récupérable de
# `memory.stat`, celui dont P3 fait son numérateur et son dénominateur.
#
# exec-rehearsal §8 (L2 attempt 7, G0 FAIL) :
#   - un conteneur dont le cgroup disparaît pendant la lecture (redémarrage,
#     arrêt) n'écrit PLUS de ligne : avant, chaque fichier manquant valait 0 et
#     `cpuset.cpus.effective` valait « 0 » (constaté : cpuset "0" à côté de
#     "31", G0 caps_surch_cpu FAIL sans aucun écart de cap) ;
#   - `transition` : le runner déclare dans `$OUT/transition` les conteneurs en
#     cours de (re)création, d'arrêt ou de relance (une ligne « <conteneur>
#     <nature> ») ; leurs lignes portent `"transition":"<nature>"`, lu avant ET
#     après la lecture du cgroup. memoire.mjs les écarte du cap de service ;
#   - `memory.max` non numérique (« max » : conteneur sans cap) est écrit entre
#     guillemets : la ligne reste du JSON et le défaut de cap reste visible.
# `CGROUP_ROOT` (défaut /sys/fs/cgroup) ne sert qu'aux recettes.
#
# exec-rehearsal §8 (L2 attempt 8, écart de 10,1 s hors transition) : la boucle
# de mesure n'appelle PLUS docker. Avant, le cache nom → cgroup vivait dans
# une substitution de commande (perdu à chaque appel) : chaque passage faisait
# `docker ps` puis un `docker inspect` par conteneur, et un `docker inspect`
# bloqué 7,8 s pendant le `compose down` de la pile externe (déconnexion de
# bench-net) a fait un trou de 10,1 s dans la série de bench-surch-restored.
# Désormais un résolveur en arrière-plan écrit `$OUT/run/sampler-ids` (« id
# nom » par conteneur retenu, remplacement atomique, `docker ps` borné par
# `timeout`) ; la boucle lit ce fichier et le cgroup par id (cache par id dans
# le shell courant). Un démon docker lent retarde la découverte d'un conteneur
# (re)créé, jamais le pas de mesure.
#
# Bash seul : aucun `jq` par passage (une boucle de 2 s sur une VM à 4 cœurs ne
# peut pas se payer un processus par conteneur et par tick). Les fichiers
# cgroup v2 sont lus directement, les champs extraits par expansion de chaîne.
set -uo pipefail
export LC_ALL=C

OUT=${OUT:-}
CGROUP_ROOT=${CGROUP_ROOT:-/sys/fs/cgroup}
INTERVAL=${INTERVAL:-2}
CONTAINER_RE=${CONTAINER_RE:-^(fairab-|bench-)}
if [[ ${BENCH_PROFILE:-} == reframe ]]; then CONTAINER_RE="^(fairab-|bench-|engine-bench-ext-|observer-)"; fi
RESOLVE_TIMEOUT_S=${RESOLVE_TIMEOUT_S:-30}
TICKS=0
ONCE=0
CHECK_FILE=
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT=${2:?}; shift 2 ;;
    --interval) INTERVAL=${2:?}; shift 2 ;;
    --container-regex) CONTAINER_RE=${2:?}; shift 2 ;;
    --ticks) TICKS=${2:?}; shift 2 ;;
    --once) ONCE=1; shift ;;
    --check) CHECK_FILE=${2:?}; shift 2 ;;
    -h|--help) sed -n '2,54p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'usage : %s --out <dir> [--interval 2] [--ticks N] [--once] [--container-regex RE] | --check <fichier>\n' "$0" >&2; exit 2 ;;
  esac
done

log() { printf '[sampler %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }

# ---- validation d'un fichier déjà écrit (--check) --------------------------
# Utilisé par sampler.test.mjs : une ligne sans `anon` est un écart, pas une
# valeur manquante tolérée. Une ligne d'en-tête ou vide est un écart aussi.
check_file() {
  local file=$1 lineno=0 rc=0 line kind
  local required_container="t container phase mem_current mem_peak mem_max anon file shmem kernel oom oom_kill max_events psi_some_avg10 psi_full_avg10 cpu_usage_usec cpuset"
  local required_host="t phase steal_ticks steal_pct mem_available_kib swap_used_kib"
  [ -s "$file" ] || { printf 'ECART fichier vide ou absent : %s\n' "$file"; return 1; }
  while IFS= read -r line; do
    lineno=$((lineno + 1))
    case "$line" in
      '{'*) ;;
      *) printf 'ECART ligne %d : pas un objet JSON\n' "$lineno"; rc=1; continue ;;
    esac
    kind=none
    case "$line" in
      *'"kind":"container"'*) kind=container ;;
      *'"kind":"host"'*) kind=host ;;
    esac
    local field
    case "$kind" in
      container)
        for field in $required_container; do
          case "$line" in
            *"\"$field\":"*) ;;
            *) printf 'ECART ligne %d (%s) : champ absent %s\n' "$lineno" "$kind" "$field"; rc=1 ;;
          esac
        done
        ;;
      host)
        for field in $required_host; do
          case "$line" in
            *"\"$field\":"*) ;;
            *) printf 'ECART ligne %d (%s) : champ absent %s\n' "$lineno" "$kind" "$field"; rc=1 ;;
          esac
        done
        ;;
      *)
        printf 'ECART ligne %d : kind inconnu\n' "$lineno"; rc=1
        ;;
    esac
  done < "$file"
  [ "$rc" -eq 0 ] && printf 'ok %s : %d lignes conformes\n' "$file" "$lineno"
  return "$rc"
}

if [ -n "$CHECK_FILE" ]; then
  check_file "$CHECK_FILE"
  exit $?
fi

[ -n "$OUT" ] || die "--out est obligatoire"
SAMPLER_FILE=$OUT/sampler.ndjson
mkdir -p "$OUT/run" "$OUT"
: > "$SAMPLER_FILE"

iso() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
phase() {
  local p=none
  [ -f "$OUT/phase" ] && p=$(tr -d '\r\n' < "$OUT/phase" 2>/dev/null)
  p=${p//\"/}
  printf '%s' "${p:-none}"
}

# ---- conteneurs retenus : résolveur hors de la boucle de mesure ------------
# exec-rehearsal §8 (attempt 8) : seul ce résolveur parle au démon docker.
IDS_FILE=$OUT/run/sampler-ids
resolve_ids_once() {
  if [[ ${BENCH_PROFILE:-} == reframe ]]; then
    local ts; ts=$(iso) || return 1
    ps -eo pid=,ppid=,comm=,cgroup= | sed "s/^/$ts /" >> "$OUT/processes.tsv" || return 1
    timeout 5 docker ps --no-trunc --format "{{.ID}} {{.Names}} {{.State}} {{.Ports}}" | sed "s/^/$ts /" >> "$OUT/containers.tsv" || return 1
  fi
  local part="$IDS_FILE.part.$BASHPID" id name reste
  if timeout "$RESOLVE_TIMEOUT_S" docker ps --no-trunc --format '{{.ID}} {{.Names}}' > "$part" 2>/dev/null; then
    { while read -r id name reste; do
        [ -n "$name" ] && [[ $name =~ $CONTAINER_RE ]] && printf '%s %s\n' "$id" "$name"
      done < "$part"; } > "$part.retenus" 2>/dev/null
    mv -f "$part.retenus" "$IDS_FILE"
  fi
  rm -f "$part" "$part.retenus"
}
resolver_loop() {
  while :; do
    [ -e "$OUT/run/stop" ] && break
    kill -0 "$SAMPLER_PID" 2>/dev/null || break
    sleep "$INTERVAL"
    resolve_ids_once
  done
}

# ---- répertoire cgroup v2 d'un conteneur, par id ---------------------------
# Appelée dans le shell courant (jamais dans `$(…)`) : le cache survit d'un
# passage à l'autre et la réponse est dans CG_DIR.
declare -A DIR_OF_ID=()
CG_DIR=
cgroup_dir() {
  local id=$1 dir
  dir=${DIR_OF_ID[$id]:-}
  if [ -n "$dir" ] && [ -d "$dir" ]; then CG_DIR=$dir; return 0; fi
  for dir in "$CGROUP_ROOT/system.slice/docker-$id.scope" "$CGROUP_ROOT/docker/$id"; do
    if [ -r "$dir/memory.stat" ]; then DIR_OF_ID[$id]=$dir; CG_DIR=$dir; return 0; fi
  done
  # exec-rehearsal : `find` sort en 1 dès qu'un sous-dossier est illisible
  # (scopes d'autres sessions) ; sous `set -e` + trap ERR, cela tuait le runner.
  dir=$(find "$CGROUP_ROOT" -maxdepth 4 -name "docker-$id.scope" -print -quit 2>/dev/null || true)
  [ -n "$dir" ] && [ -r "$dir/memory.stat" ] || return 1
  DIR_OF_ID[$id]=$dir
  CG_DIR=$dir
}

# Première ligne d'un fichier cgroup ; échec (code 1) si le fichier est absent
# ou vide. exec-rehearsal §8 : l'ancien défaut « 0 » transformait un cgroup
# disparu en cpuset "0" et en caps à 0.
read_first() { local v; v=$(head -1 "$1" 2>/dev/null) || return 1; [ -n "$v" ] || return 1; printf '%s' "$v"; }

# Un nombre reste nu ; toute autre valeur (« max ») devient une chaîne JSON.
json_num_or_str() {
  case "$1" in
    ''|*[!0-9]*) printf '"%s"' "${1//\"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# Nature de la transition déclarée pour un conteneur (`$OUT/transition`, une
# ligne « <conteneur> <nature> » par transition ouverte), vide sinon.
transition_of() {
  local name=$1 c k _
  [ -f "$OUT/transition" ] || return 0
  { while read -r c k _; do
      [ "$c" = "$name" ] && { printf '%s' "${k//\"/}"; return 0; }
    done < "$OUT/transition"; } 2>/dev/null
  return 0
}

# Toutes les transitions ouvertes, pour la ligne d'hôte (« a:restart b:start »).
transitions_open() {
  local c k _ out=''
  [ -f "$OUT/transition" ] || return 0
  { while read -r c k _; do
      [ -n "$c" ] && out="${out:+$out }${c//\"/}:${k//\"/}"
    done < "$OUT/transition"; } 2>/dev/null
  printf '%s' "$out"
}

emit_container() {
  local name=$1 dir=$2 mem_current mem_peak mem_max anon=0 file=0 shmem=0 kernel=0 pgmajfault=0
  local oom=null oom_kill=null max_events=0 k v usage=0 throttled=0 psome=0 pfull=0 cpuset=''
  local transition_before transition_after transition
  transition_before=$(transition_of "$name")
  # Les fichiers sans lesquels la ligne ne dit rien de vrai : leur absence est
  # un cgroup qui disparaît (conteneur arrêté ou recréé entre deux lectures).
  mem_max=$(read_first "$dir/memory.max") || return 1
  mem_current=$(read_first "$dir/memory.current") || return 1
  # `memory.peak` n'existe qu'à partir du noyau 5.19 : 0 s'il manque.
  mem_peak=$(read_first "$dir/memory.peak") || mem_peak=0
  { while read -r k v; do
      case "$k" in
        anon) anon=$v ;;
        file) file=$v ;;
        shmem) shmem=$v ;;
        kernel) kernel=$v ;;
        pgmajfault) pgmajfault=$v ;;
      esac
    done < "$dir/memory.stat"; } 2>/dev/null || return 1
  { while read -r k v; do
      case "$k" in
        oom) oom=$v ;;
        oom_kill) oom_kill=$v ;;
        max) max_events=$v ;;
      esac
    done < "$dir/memory.events"; } 2>/dev/null || return 1
  # PSI peut être désactivé (`psi=0`) : 0 s'il manque, comme avant.
  { while read -r k v _; do
      case "$k" in
        some) psome=${v#avg10=} ;;
        full) pfull=${v#avg10=} ;;
      esac
    done < "$dir/memory.pressure"; } 2>/dev/null || true
  { while read -r k v; do
      case "$k" in
        usage_usec) usage=$v ;;
        throttled_usec) throttled=$v ;;
      esac
    done < "$dir/cpu.stat"; } 2>/dev/null || return 1
  # Cpuset illisible : chaîne vide (inconnu), jamais « 0 ».
  cpuset=$(read_first "$dir/cpuset.cpus.effective") || cpuset=''
  # Le cgroup a disparu pendant la lecture : les valeurs mêlent un conteneur qui
  # s'arrête et un répertoire absent, la ligne n'est pas écrite.
  [ -d "$dir" ] || return 1
  transition_after=$(transition_of "$name")
  transition=${transition_before:-$transition_after}
  printf '{"kind":"container","t":"%s","container":"%s","phase":"%s","transition":"%s","mem_current":%s,"mem_peak":%s,"mem_max":%s,"anon":%s,"file":%s,"shmem":%s,"kernel":%s,"oom":%s,"oom_kill":%s,"max_events":%s,"psi_some_avg10":%s,"psi_full_avg10":%s,"cpu_usage_usec":%s,"cpu_throttled_usec":%s,"cpuset":"%s","pgmajfault":%s}\n' \
    "$(iso)" "$name" "$(phase)" "$transition" "$(json_num_or_str "$mem_current")" "$(json_num_or_str "$mem_peak")" "$(json_num_or_str "$mem_max")" \
    "$anon" "$file" "$shmem" "$kernel" "$oom" "$oom_kill" "$max_events" \
    "${psome:-0}" "${pfull:-0}" "$usage" "$throttled" "$cpuset" "$pgmajfault"
}

# ---- ligne hôte : vol CPU, mémoire disponible, swap ------------------------
PREV_STEAL=0
PREV_TOTAL=0
emit_host() {
  local steal=0 total=0 dsteal=0 dtotal=0 steal_pct=0
  local mem_available=0 swap_total=0 swap_free=0
  # `_` n'est pas une cible de `read` utilisable (variable spéciale de bash) :
  # on demande directement les deux colonnes utiles.
  read -r steal total < <(awk '/^cpu /{s=0; for(i=2;i<=9;i++) s+=$i; print $9, s}' /proc/stat)
  steal=${steal:-0}
  total=${total:-0}
  if [ "$PREV_TOTAL" -gt 0 ] && [ "$total" -gt "$PREV_TOTAL" ]; then
    dsteal=$((steal - PREV_STEAL))
    dtotal=$((total - PREV_TOTAL))
    steal_pct=$(awk -v d="$dsteal" -v t="$dtotal" 'BEGIN{printf "%.2f", (t>0)? 100*d/t : 0}')
  fi
  PREV_STEAL=$steal
  PREV_TOTAL=$total
  local k v reste
  while read -r k v reste; do
    case "$k" in
      MemAvailable:) mem_available=$v ;;
      SwapTotal:) swap_total=$v ;;
      SwapFree:) swap_free=$v ;;
    esac
  done < /proc/meminfo
  # exec-rehearsal : la ligne d'hôte porte aussi la phase (G0 : steal p95 et
  # MemAvailable « dans chaque phase mesurée » ; sans elle, memoire.mjs ne
  # pouvait grouper l'hôte que sous « sans-phase »).
  # exec-rehearsal §8 : `transition` liste les transitions déclarées ouvertes à
  # cet instant (« conteneur:nature »), vide sinon.
  printf '{"kind":"host","t":"%s","phase":"%s","transition":"%s","steal_ticks":%s,"steal_pct":%s,"mem_available_kib":%s,"swap_used_kib":%s,"swap_free_kib":%s,"swap_total_kib":%s}\n' \
    "$(iso)" "$(phase)" "$(transitions_open)" "$steal" "$steal_pct" "$mem_available" "$((swap_total - swap_free))" "$swap_free" "$swap_total"
}

tick() {
  local id name queue ligne
  local -a retenus=()
  { [ -f "$IDS_FILE" ] && mapfile -t retenus < "$IDS_FILE"; } 2>/dev/null || true
  for ligne in "${retenus[@]}"; do
    read -r id name queue <<< "$ligne"
    [ -n "${name:-}" ] || continue
    if cgroup_dir "$id"; then
      emit_container "$name" "$CG_DIR" >> "$SAMPLER_FILE" || log "conteneur $name illisible (sorti entre deux lectures)"
    else
      log "conteneur $name illisible (cgroup de ${id:0:12} absent : arrêté ou recréé)"
    fi
  done
  emit_host >> "$SAMPLER_FILE"
}

stop_requested() { [ -e "$OUT/run/stop" ]; }

log "démarrage : sortie $SAMPLER_FILE, intervalle ${INTERVAL}s, conteneurs /$CONTAINER_RE/"
SAMPLER_PID=$$
RESOLVER_PID=
rm -f "$IDS_FILE"
resolve_ids_once
if [ "$ONCE" != "1" ]; then
  resolver_loop &
  RESOLVER_PID=$!
fi
stop_resolver() {
  [ -n "$RESOLVER_PID" ] || return 0
  # Signal d'abord (différé par bash tant que son enfant tourne), puis ses
  # enfants (sleep, timeout/docker) : le résolveur meurt aussitôt après.
  kill "$RESOLVER_PID" 2>/dev/null || true
  pkill -P "$RESOLVER_PID" 2>/dev/null || true
  wait "$RESOLVER_PID" 2>/dev/null || true
  RESOLVER_PID=
}
trap stop_resolver EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
n=0
while :; do
  tick
  n=$((n + 1))
  [ "$ONCE" = "1" ] && break
  [ "$TICKS" -gt 0 ] && [ "$n" -ge "$TICKS" ] && break
  stop_requested && break
  sleep "$INTERVAL"
done
log "arrêt après $n passage(s) : $SAMPLER_FILE ($(wc -l < "$SAMPLER_FILE") lignes)"
