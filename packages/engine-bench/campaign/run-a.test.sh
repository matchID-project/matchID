#!/usr/bin/env bash
# run-a.test.sh — recette de run-a.sh qui EXÉCUTE le script, sur une VM factice.
#
#   ./run-a.test.sh
#
# Pourquoi cette forme (revue W1-14 et W1-02/W1-07/W1-08/W1-09/W1-13/W1-20) : la
# recette d'avant cherchait des chaînes dans le texte de run-a.sh. Elle était
# verte alors que le runner ne poussait rien en cas d'échec, ne mesurait qu'un
# moteur à l'étranglement et tuait son pilote au délai. Ici le vrai run-a.sh est
# lancé, avec :
#   - un `$IN` factice (bundle minimal : pack.sh réel, talons pour fair-ab.sh,
#     le générateur de charge et load-driver-patch.mjs) ;
#   - des binaires factices en tête de PATH : docker, curl, tsx, s5cmd,
#     systemctl, poweroff. Chacun journalise ses arguments, ce qui permet
#     d'affirmer ce que le runner a réellement demandé ;
#   - un faux bucket sur disque : les poussées y atterrissent, donc « a poussé »
#     se lit dans des fichiers, pas dans un journal.
# Aucune VM, aucun réseau, aucun secret réel (les clés du banc sont inventées).
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/test-run-a.
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
RUN_A=$B/run-a.sh
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-run-a}
RC=0
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
log() { printf '[run-a.test] %s\n' "$*"; }

rm -rf "$W"
mkdir -p "$W/bin" "$W/in/scripts" "$W/in/surch/deploy/bench-local" \
         "$W/in/surch/scripts/bench" "$W/in/surch/tests/matchid_compat/deces" \
         "$W/in/matchid/packages/deces-backend/src" "$W/in/corpus" \
         "$W/in/oracle" "$W/in/compose" "$W/in/fixtures" "$W/in/manifest.json.d" \
         "$W/in/images" "$W/in/toolchain/bin" "$W/state" "$W/root"
rmdir "$W/in/manifest.json.d"
chmod 755 "$W/in/surch/deploy/bench-local" "$W/in/scripts"

# ---------------------------------------------------------------------------
# 1. binaires factices
# ---------------------------------------------------------------------------
# `docker` : état minimal suffisant pour run-a.sh (preflight, IP, OOM, caps).
cat > "$W/bin/docker" <<'FAKE'
#!/usr/bin/env bash
S=${FAKE_DOCKER_STATE:?}
printf 'docker %s\n' "$*" >> "$S/../docker.log"
cmd=${1:-}
[ $# -gt 0 ] && shift
case "$cmd" in
  version) printf '29.1.3\n' ;;
  info)    printf 'overlay2\n' ;;
  ps)      : ;;
  image)
    [ -e "$S/image-absent" ] && exit 1
    # fix3 : `image inspect -f` rend ce qu'un magasin classique rendrait.
    fmt=
    while [ $# -gt 0 ]; do case "$1" in -f|--format) fmt=${2:-}; shift 2 ;; *) shift ;; esac; done
    case "$fmt" in
      *revision*) printf '%s\n' "${FAKE_IMAGE_REVISION:-4a578ce48d089e908959acb196cd06e659dc34cd}" ;;
      *RepoDigests*) : ;;
      *Id*) printf 'sha256:%s\n' "${FAKE_IMAGE_CONFIG:-c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00}" ;;
    esac
    exit 0 ;;
  network) case "${1:-}" in inspect) exit 1 ;; *) exit 0 ;; esac ;;
  volume|load|save|rm|create|network) exit 0 ;;
  run)
    name= prev=
    for a in "$@"; do [ "$prev" = "--name" ] && name=$a; prev=$a; done
    [ -n "$name" ] || name="anon-$RANDOM"
    mkdir -p "$S/$name"
    printf '%s\n' "$*" > "$S/$name/run.args"
    # `docker run -d` attend un identifiant ; `docker run --rm … du` attend une
    # sortie exploitable (run-a.sh en fait un octet de données restaurées).
    case "$*" in *"du -sb"*) printf '1234567\n' ;; *) printf 'fkc%s\n' "$RANDOM" ;; esac
    ;;
  exec) printf '3400000000\n' ;;
  inspect)
    fmt= name=
    while [ $# -gt 0 ]; do
      case "$1" in
        -f|--format) fmt=${2:-}; shift 2 ;;
        -*) shift ;;
        *) name=$1; shift ;;
      esac
    done
    case "$fmt" in
      *NetworkSettings*) printf '172.18.0.5\n' ;;
      # fix3 : NOMS de variables seulement (gabarit `split`), jamais les valeurs.
      *Config.Env*)
        # review-fix3 F10(b) : un conteneur lancé par le runner rend les NOMS
        # réellement passés (`-e X=…` et le fichier --env-file) ; un conteneur
        # de fair-ab (talon, jamais lancé ici) rend l'env complet du harnais.
        if [ -s "$S/$name/run.args" ]; then
          printf 'PATH\nMALLOC_CONF\n'
          set -- $(cat "$S/$name/run.args")
          while [ $# -gt 0 ]; do
            case "$1" in
              -e) printf '%s\n' "${2%%=*}"; shift 2 ;;
              --env-file) [ -s "$2" ] && cut -d= -f1 "$2"; shift 2 ;;
              *) shift ;;
            esac
          done
        else
          printf 'PATH\nMALLOC_CONF\nSURCH_PORT\nSURCH_ELASTIC_PRODUCT_COMPAT\nSURCH_DATA_DIR\nSURCH_POSTINGS_DISK\nSURCH_SOURCE_COMPRESS\nSURCH_FLUSH_BUDGET_BYTES\nSURCH_MERGE_FANIN\nSURCH_MERGE_MAX_DOCS\nSURCH_DENSIFY_BUDGET_DOCS\n'
        fi
        [ -n "${FAKE_CONTAINER_TOGGLE:-}" ] && printf '%s\n' "$FAKE_CONTAINER_TOGGLE"
        : ;;
      *OOMKilled*ExitCode*) printf '%s %s\n' \
        "$(cat "$S/$name/oom" 2>/dev/null || echo false)" \
        "$(cat "$S/$name/exit" 2>/dev/null || echo 0)" ;;
      *OOMKilled*) cat "$S/$name/oom" 2>/dev/null || echo false ;;
      *Id*) printf 'fkc%s\n' "$(printf '%s' "$name" | cksum | cut -d' ' -f1)" ;;
      *) : ;;
    esac
    ;;
  *) : ;;
esac
exit 0
FAKE

# `curl` : ES/surch et poussées S3. Les compteurs de cache avancent à chaque
# relevé, ce qui rend le delta (W1-13) mesurable.
cat > "$W/bin/curl" <<'FAKE'
#!/usr/bin/env bash
S=${FAKE_CURL_STATE:?}
url= upload= out= wfmt=
while [ $# -gt 0 ]; do
  case "$1" in
    -T) upload=$2; shift 2 ;;
    -o) out=$2; shift 2 ;;
    -w) wfmt=$2; shift 2 ;;
    -K|-X|-H|-d|--data-binary|-u|--connect-timeout|--max-time|--retry|--retry-delay) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
printf 'curl %s\n' "$url" >> "$S/curl.log"
if [ -n "$upload" ]; then
  [ -e "$S/fail-put" ] && exit 22
  [ -s "$upload" ] || exit 3
  key=${url#http://*/}
  key=${key#"${FAKE_BUCKET:-campaign-bench}"/}
  dst=$S/bucket/$key
  mkdir -p "$(dirname -- "$dst")" && cp -- "$upload" "$dst" || exit 22
  printf '%s\n' "$url" >> "$S/puts.log"
  exit 0
fi
case "$url" in
  # review-fix3 F6 : FAKE_EMPTY_AFTER_RESTART=1 → l'index paraît vide dès que le
  # runner a relancé lui-même fairab-surch (palier d'étranglement).
  */_count*)
    if [ "${FAKE_EMPTY_AFTER_RESTART:-0}" = 1 ] && [ -e "$S/fairab-surch/run.args" ]; then body='{"count":0}'
    else body='{"count":28917511}'; fi ;;
  */_stats/request_cache*)
    p=$(cat "$S/hits-es" 2>/dev/null || echo 0)
    echo $((p + 37)) > "$S/hits-es"
    # fix3 : schéma réel d'ES 8 (`RequestCacheStats`) : hit_count/miss_count.
    body="{\"_all\":{\"total\":{\"request_cache\":{\"memory_size_in_bytes\":1,\"evictions\":0,\"hit_count\":$p,\"miss_count\":500}}}}" ;;
  */_prometheus_metrics*)
    p=$(cat "$S/hits-surch" 2>/dev/null || echo 0)
    echo $((p + 3)) > "$S/hits-surch"
    body="# TYPE surch_search_cache_hit_total counter
surch_search_cache_hit_total $p
surch_search_cache_miss_total 1500"
    # fix3 : compteur du tri ordonné, enregistré au premier usage (absent à 0).
    o=$(cat "$S/ordered" 2>/dev/null || echo 0)
    [ "$o" -gt 0 ] && body="$body
# TYPE surch_field_sort_ordered_terms_total counter
surch_field_sort_ordered_terms_total $o" ;;
  */_snapshot/*) body='{"accepted":true}' ;;
  */_search*) body='{"hits":{"total":{"value":1}}}' ;;
  *) body='{}' ;;
esac
if [ -n "$out" ]; then
  printf '%s' "$body" > "$out"
  [ -n "$wfmt" ] && printf '200'
  exit 0
fi
printf '%s\n' "$body"
exit 0
FAKE

# `tsx` : générateur de corpus de charge, pilote de jambe, pilote d'étranglement.
# Le statut de chaque palier est piloté par FAKE_SQUEEZE_FAIL/FAKE_SQUEEZE_SLOW
# (`moteur:cap`), ce qui permet de vérifier la règle du plancher.
cat > "$W/bin/tsx" <<'FAKE'
#!/usr/bin/env bash
S=${FAKE_TSX_STATE:?}
script=${1:-}; shift || true
printf 'tsx %s %s\n' "$script" "$*" >> "$S/tsx.log"
printf 'PASS_PROBE=%s %s\n' "${PASS_PROBE:-}" "$*" >> "$S/tsx-env.log"
# fix3 : un pilote surch qui trie fait avancer le compteur du tri ordonné (sauf
# FAKE_ORDERED_FLAT=1 : tri retombé sur le chemin _source).
if [ "${PASS_PROBE:-}" = surch ] && [ "${FAKE_ORDERED_FLAT:-0}" != 1 ]; then
  o=$(cat "$S/ordered" 2>/dev/null || echo 0); echo $((o + 7)) > "$S/ordered"
fi
case "$script" in --version) printf 'tsx 4.19.0\n'; exit 0 ;; esac
out= engine=unknown
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out=$2; shift 2 ;;
    *) shift ;;
  esac
done
case "$script" in
  *gen-deces-backend-load.ts)
    printf '{"requests":['
    for k in 0 1 2 3 4 5 6 7 8 9; do
      [ "$k" -gt 0 ] && printf ','
      printf '{"name":"search#%s","request":{"method":"POST","path":"/_search","body":{"query":{"match_all":{}}}}}' "$k"
    done
    printf ']}\n'
    exit 0 ;;
esac
# review-fix3 F4 : jambe de charge ES longue au premier plan (`exec` : le TERM
# relayé par `timeout` atteint bien le processus qui dort).
case "$out" in */load-es.json) [ -n "${FAKE_TSX_SLEEP:-}" ] && exec sleep "$FAKE_TSX_SLEEP" ;; esac
case "$out" in
  */squeeze-es-*) engine=es ;;
  */squeeze-*)    engine=surch ;;
  */load-es.json) engine=es ;;
  */load-surch*.json) engine=surch ;;
esac
mkdir -p "$(dirname -- "$out")" 2>/dev/null || true
case "$out" in
  */squeeze-*)
    cap=$(basename -- "$out" .json); cap=${cap##*-}
    rc2=0 err=0
    for f in ${FAKE_SQUEEZE_FAIL:-}; do [ "$f" = "$engine:$cap" ] && { rc2=1; err=7; }; done
    for f in ${FAKE_SQUEEZE_SLOW:-}; do [ "$f" = "$engine:$cap" ] && rc2=124; done
    jq -n --arg e "$engine" --argjson c "$cap" --argjson n "$err" \
      '{engine:$e, cap_mib:$c, search:{all:{errors:$n,count:10}}, link:{all:{errors:0,count:10}}}' > "$out"
    exit "$rc2" ;;
esac
jq -n --arg e "$engine" --argjson mh "${FAKE_MEASURED_HITS:-0}" '{rounds:3,
  search:{wall_ms:60000, all:{errors:0,count:2400}},
  link:{wall_ms:90000, all:{errors:0,count:2500}},
  driver_patch:{cache_on_round:{all:{count:20}},
                pass_probe:{probe:$e, measured_request_cache_hits:$mh}}}
  | if env.FAKE_NO_PROBE == "1" then del(.driver_patch.pass_probe) else . end' > "$out"
exit 0
FAKE

# `s5cmd` : `--endpoint-url … cp <src> <s3://bucket/clef>` écrit dans le faux
# bucket. `$S/s5cmd-fail` force l'échec (cas « rien ne part », W1-09).
cat > "$W/bin/s5cmd" <<'FAKE'
#!/usr/bin/env bash
S=${FAKE_S5CMD_STATE:?}
printf 's5cmd %s\n' "$*" >> "$S/s5cmd.log"
[ -e "$S/s5cmd-fail" ] && exit 1
[ "${1:-}" = "--endpoint-url" ] && shift 2
cmd=${1:-}; shift || true
case "$cmd" in
  version) printf 's5cmd v2.2.2-fake\n'; exit 0 ;;
  cp)
    src=${1:-}; dst=${2:-}
    case "$dst" in
      s3://*)
        key=${dst#s3://}; key=${key#*/}
        mkdir -p "$S/bucket/$(dirname -- "$key")" && cp -- "$src" "$S/bucket/$key" || exit 1
        printf '%s\n' "$dst" >> "$S/puts.log" ;;
      *) exit 1 ;;
    esac
    exit 0 ;;
esac
exit 0
FAKE

cat > "$W/bin/systemctl" <<'FAKE'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "${FAKELOG:?}/systemctl.log"
case "${1:-}" in show) printf '2026-12-06 10:00:00 UTC\n' ;; esac
exit 0
FAKE
# `taskset` : journalise l'épinglage puis exécute le vrai (W1-15). Sans ce
# relais, la recette ne peut pas prouver que le pilote a été épinglé.
cat > "$W/bin/taskset" <<'FAKE'
#!/usr/bin/env bash
printf 'taskset %s\n' "$*" >> "${FAKELOG:?}/taskset.log"
exec /usr/bin/taskset "$@"
FAKE
cat > "$W/bin/poweroff" <<'FAKE'
#!/usr/bin/env bash
printf 'poweroff %s\n' "$*" >> "${FAKELOG:?}/poweroff.log"
exit 0
FAKE
chmod 755 "$W/bin"/*

# ---------------------------------------------------------------------------
# 2. bundle factice : pack.sh est le vrai, le reste sont des talons
# ---------------------------------------------------------------------------
cp "$B/pack.sh" "$W/in/scripts/pack.sh"
# review-fix3 F1 : le runner agrège lui-même l'échantillonneur et, lancé seul,
# vérifie le manifeste : les VRAIS modules, pas des talons.
cp "$B/memoire.mjs" "$B/manifest-verify.mjs" "$W/in/scripts/"

cat > "$W/in/scripts/sampler.sh" <<'STUB'
#!/usr/bin/env bash
# talon de sampler.sh : vivant, il écrit une ligne toutes les 0,2 s dans
# $OUT/sampler.ndjson et s'arrête sur $OUT/run/stop. FAKE_SAMPLER=dead meurt.
set -uo pipefail
out=
while [ $# -gt 0 ]; do case "$1" in --out) out=$2; shift 2 ;; *) shift ;; esac; done
: "${out:?}"
[ "${FAKE_SAMPLER:-ok}" = dead ] && exit 1
mkdir -p "$out/run"
# exec-rehearsal : lignes au format EXACT de sampler.sh (conteneurs fair-ab et
# hôte, phase courante), pour que memoire.mjs → verdict.mjs se lisent de bout
# en bout (G0 caps, steal, MemAvailable, écarts).
while [ ! -e "$out/run/stop" ]; do
  t=$(date -u +%FT%T.%3NZ); p=$(cat "$out/phase" 2>/dev/null || echo boot)
  for c in fairab-es fairab-surch fairab-restore; do
    printf '{"kind":"container","t":"%s","container":"%s","phase":"%s","mem_current":2000000000,"mem_peak":2100000000,"mem_max":4831838208,"anon":1500000000,"file":400000000,"shmem":0,"kernel":1000000,"oom":0,"oom_kill":0,"max_events":0,"psi_some_avg10":0.10,"psi_full_avg10":0.00,"cpu_usage_usec":1000,"cpu_throttled_usec":0,"cpuset":"0"}\n' "$t" "$c" "$p" >> "$out/sampler.ndjson"
  done
  printf '{"kind":"host","t":"%s","phase":"%s","steal_ticks":0,"steal_pct":0.5,"mem_available_kib":9437184,"swap_used_kib":0,"swap_free_kib":0,"swap_total_kib":0}\n' "$t" "$p" >> "$out/sampler.ndjson"
  sleep 0.2
done
exit 0
STUB

cat > "$W/in/scripts/load-driver-patch.mjs" <<'STUB'
// talon de load-driver-patch.mjs : recopie la source et écrit sa provenance.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
const a = {};
for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
mkdirSync(dirname(a.dest), { recursive: true });
writeFileSync(a.dest, readFileSync(a.source, 'utf8'));
writeFileSync(a.provenance, JSON.stringify({ source: a.source, patched: true }));
STUB

cat > "$W/in/surch/scripts/bench/deces-backend-load.ts" <<'STUB'
// talon : la copie dérivée n'est jamais exécutée (tsx est factice).
export const stub = true;
STUB
: > "$W/in/matchid/packages/deces-backend/src/buildRequest.ts"
printf '{"deces":{}}\n' > "$W/in/surch/tests/matchid_compat/deces/mapping_real.json"

cat > "$W/in/surch/deploy/bench-local/fair-ab.sh" <<'STUB'
#!/usr/bin/env bash
# talon de fair-ab.sh : annonce son hold puis dort (run-a.sh le réveille par
# `pkill -f '^sleep <HOLD>$'`). FAKE_FAB=die sort avant le hold, FAKE_FAB=hang
# ne l'annonce jamais (cas « runner bloqué » de la couche 2).
set -uo pipefail
HOLD_SECONDS=${HOLD_SECONDS:-7201}
# fix3 : bascules surch héritées par le harnais (noms seuls) — aucune attendue.
compgen -e | grep -E '^SURCH_(FUZZY_UNION|ORDERED_SORT)' > "${OUT_DIR:-.}/inherited-toggles.txt" || true
# W1-05 : le vrai fair-ab.sh@d209516:32 lit ${HOME} sous `set -u` ; le talon aussi.
printf '%s\n' "${HOME}" > "${OUT_DIR:-.}/fab-home.txt"
case "${FAKE_FAB:-ok}" in
  die) echo "[fair-ab talon] échec avant le hold" >&2; exit 1 ;;
  hang)
    # Jamais de hold : le runner reste bloqué dans sa boucle d'attente, comme
    # une indexation qui ne rend pas la main. Le talon sort quand la recette
    # dépose son sentinelle, donc aucun processus ne survit au cas.
    for _ in $(seq 1 900); do
      [ -e "${FAKE_FAB_SENTINEL:-/nonexistent}" ] && exit 0
      sleep 1
    done
    exit 0 ;;
esac
echo "[fair-ab talon] indexation terminée — HOLD_SECONDS=$HOLD_SECONDS"
sleep "$HOLD_SECONDS"
echo "[fair-ab talon] hold terminé, démontage"
exit 0
STUB
chmod 755 "$W/in/scripts/sampler.sh" "$W/in/surch/deploy/bench-local/fair-ab.sh"

jq -n '{schema:"campaign-v1/manifest",
  surch:{imageCommit:"4a578ce48d089e908959acb196cd06e659dc34cd",
         harnessCommit:"d209516bf63a5aee64b46b669856eecbe0767596",
         tag:"campaign-v1/surch:sha-4a578ce",
         image:"ghcr.io/rhanka/surch@sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad",
         pinnedDigest:"sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad"},
  corpus:{path:"corpus/deces-28M.ndjson.zst", docs:28917511, bytes:1},
  images:[{file:"images/surch.tar", tag:"campaign-v1/surch:sha-4a578ce", roles:["a"],
           archive:{config_digest:"sha256:c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00"}},
          {file:"images/es.tar", tag:"campaign-v1/es:8.6.1", roles:["a"]}],
  files:[{path:"scripts/run-a.sh", sha256:"talon"}]}' > "$W/in/manifest.json"
: > "$W/in/images/surch.tar"
: > "$W/in/images/es.tar"
printf '{"a":1}\n' | zstd -q -o "$W/in/corpus/deces-28M.ndjson.zst"
# review-fix3 F1 : manifeste COHÉRENT avec l'arbre (empreintes réelles, identité
# d'archive complète), pour que manifest-verify rende 0 écart et que G0
# digests_corpus puisse passer sur l'arbre produit par le vrai runner.
_sha() { sha256sum "$1" | cut -d' ' -f1; }
_e=$(_sha "$W/in/images/es.tar")
jq --arg e "$_e" --arg c "$(_sha "$W/in/corpus/deces-28M.ndjson.zst")" \
   --argjson cb "$(stat -c %s "$W/in/corpus/deces-28M.ndjson.zst")" \
   --arg p "$(_sha "$W/in/scripts/pack.sh")" --argjson pb "$(stat -c %s "$W/in/scripts/pack.sh")" '
  .corpus.sha256 = $c | .corpus.bytes = $cb
  | .files = [{path:"images/es.tar", bytes:0, sha256:$e}, {path:"images/surch.tar", bytes:0, sha256:$e},
              {path:"scripts/pack.sh", bytes:$pb, sha256:$p}]
  | .images |= map(.archive = ((.archive // {}) + {manifest_digest:"sha256:m", diff_ids:["sha256:d"]}
                               | .config_digest = (.config_digest // "sha256:es")) | .sha256 = $e)' \
  "$W/in/manifest.json" > "$W/in/manifest.json.part" && mv "$W/in/manifest.json.part" "$W/in/manifest.json"
# Clés S3 du banc : noms réels, valeurs inventées, jamais affichées.
( umask 077
  printf 'BENCH_S3_ACCESS_KEY=BENCHFAKEKEY\nBENCH_S3_SECRET_KEY=benchfakesecret\nBENCH_S3_BUCKET=campaign-bench\n' \
    > "$W/s3.env" )

# ---------------------------------------------------------------------------
# 3. lancement : un cas = un $ROOT neuf
# ---------------------------------------------------------------------------
#
# fix3 : `BOOT_EPOCH` est ancré à « maintenant » pour chaque cas (un cas peut le
# surcharger). Sans cela, T0 = maintenant − uptime de la STATION : dès que la
# station tourne depuis plus de 6 h 30, l'échéance de la VM est « déjà passée »,
# chaque palier d'étranglement est sauté et le cas nominal échoue — une recette
# qui dépend de l'uptime de la machine qui la lance.
# run_run <nom> [VAR=val …] : lance run-a.sh dans $W/root/<nom>. Affiche le code
# de retour sur la sortie standard, tout le journal va dans <nom>/console.log.
run_run() {
  local name=$1; shift
  local root=$W/root/$name
  mkdir -p "$root/in" "$root/out" "$root/run" "$W/state/$name"
  # bench.env : run-a.sh, pack.sh et stop.sh le relisent (chemins, rôle, préfixe).
  cat > "$root/run/bench.env" <<EOF
BENCH_ROOT=$root
BENCH_IN=$root/in
BENCH_OUT=$root/out
BENCH_RUN=$root/run
VM_ROLE=a
$( [ "${RUN_NO_HOME:-0}" = 1 ] || printf 'HOME=%s' "$root/home" )
TMPDIR=$root/run
XDG_RUNTIME_DIR=$root/run
S3_ENDPOINT=http://127.0.0.1:9
S3_REGION=fr-par
$( [ "${RUN_NO_PREFIX:-0}" = 1 ] || printf 'S3_PREFIX=campaign-v1' )
RUN_ID=2026-12-06T100000Z-a
EOF
  mkdir -p "$root/home"
  (
    cd "$W" || exit 1
    # W1-05 : RUN_NO_HOME=1 lance le runner SANS HOME, comme cloud-init.
    local -a home_env=(HOME="$root/home")
    [ "${RUN_NO_HOME:-0}" = 1 ] && home_env=()
    env ${RUN_NO_HOME:+-u HOME} ${RUN_NO_PREFIX:+-u S3_PREFIX} \
      PATH="$W/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
      "${home_env[@]}" \
      BENCH_IN="$W/in" BENCH_OUT="$root/out" BENCH_RUN="$root/run" \
      S3_ENV_FILE="$W/s3.env" S3_ENDPOINT="http://127.0.0.1:9" $( [ "${RUN_NO_PREFIX:-0}" = 1 ] && echo RUN_NO_PREFIX=1 || echo S3_PREFIX=campaign-v1 ) \
      RUN_ID=2026-12-06T100000Z-a VM_ROLE=a \
      FAKE_DOCKER_STATE="$W/state/$name" FAKE_CURL_STATE="$W/state/$name" \
      FAKE_TSX_STATE="$W/state/$name" FAKE_S5CMD_STATE="$W/state/$name" \
      FAKELOG="$W/state/$name" FAKE_BUCKET=campaign-bench \
      FAKE_FAB_SENTINEL="$root/abort" \
      RETRY_BACKOFF_S=0 PUSH_BACKOFF_S=0 RUN_A_LOG=1 SQUEEZE_SET_STRIDE=5 PIN_CPUS=1-3 \
      BOOT_EPOCH="$(date -u +%s)" \
      "$@" \
      timeout 180 bash "$RUN_A" --no-poweroff
  ) > "$root/console.log" 2>&1
  local rc=$?
  # Libère un talon resté en attente de hold, et n'oublie aucun processus.
  : > "$root/abort"
  printf '%s\n' "$rc"
}

# Garde-fou : aucune extinction réelle de la station de travail.
if ! PATH="$W/bin:/usr/bin:/bin" command -v systemctl | grep -qx "$W/bin/systemctl"; then
  printf 'systemctl factice absent du PATH : recette interrompue (sécurité)\n' >&2
  exit 2
fi

# ---------------------------------------------------------------------------
# 4. cas 1 : campagne nominale, étranglement des DEUX moteurs (W1-07)
# ---------------------------------------------------------------------------
log "cas 1 : campagne nominale (les deux moteurs, étranglement)"
# fix3 : l'environnement de l'appelant porte les bascules surch (comme un
# bench.env fautif) ; le runner doit les retirer et le dire.
# review-fix3 F5 : un palier ne démarre que s'il tient avant la fin du hold
# (T_READY + délai du pilote + 60 s) : HOLD=400 et T_READY=5 laissent toute
# l'échelle tenir ; SQUEEZE_MIN_TIMEOUT_S=5 laisse le délai dérivé (60 s) décider.
rc=$(run_run nominal HOLD=400 T_READY=5 SQUEEZE_MIN_TIMEOUT_S=5 FAKE_SQUEEZE_FAIL="es:3584 surch:2560" SURCH_FUZZY_UNION=0 SURCH_ORDERED_SORT=0)
R=$W/root/nominal
[ "$rc" = 0 ] && ok "run-a.sh sort en 0" || fail "run-a.sh sort en $rc (voir $R/console.log)"

for f in phases.ndjson oom.jsonl cache-stats.jsonl counts.jsonl sampler.ndjson \
         restore-timing.json containers.json versions.txt caps.json squeeze-summary.json \
         cache-stats.json load-corpus-provenance.json ordered-sort.json surch-image.json \
         counts.json memoire.json manifest-check.json; do
  [ -s "$R/out/$f" ] && ok "preuve écrite : $f" || fail "preuve manquante : $f"
done

# W1-26 : le corpus de charge part avec son empreinte, pour que L3 compare les
# corpus de deux VM au lieu de supposer que la génération (SETS, SEED=42) est
# identique.
if [ -s "$R/out/load-corpus.json" ] && [ -s "$R/out/load-corpus.sha256" ] \
   && [ "$(cut -d' ' -f1 "$R/out/load-corpus.sha256")" = "$(sha256sum "$R/out/load-corpus.json" | cut -d' ' -f1)" ]; then
  ok "empreinte du corpus de charge écrite et juste (W1-26)"
else
  fail "load-corpus.sha256 absent ou faux"
fi

# W1-07 : un rapport d'étranglement PAR moteur, même échelle, même règle.
for e in es surch; do
  f=$R/out/squeeze-$e.json
  if [ -s "$f" ]; then
    ok "étranglement mesuré pour $e ($(jq -r '.steps | length' "$f") palier(s))"
  else
    fail "aucun étranglement pour $e : le critère 2 du propriétaire reste OPEN"
  fi
done
if [ -s "$R/out/squeeze-es.json" ] && [ -s "$R/out/squeeze-surch.json" ]; then
  lat=$(jq -c '.ladder_mib' "$R/out/squeeze-es.json")
  [ "$lat" = "[4096,3584,3072,2560,2048,1536,1024]" ] \
    && ok "échelle par défaut 4096→1024 par 512 ($lat)" \
    || fail "échelle inattendue : $lat"
  [ "$(jq -c '.ladder_mib' "$R/out/squeeze-surch.json")" = "$lat" ] \
    && ok "même échelle pour les deux moteurs (besoin contre besoin)" \
    || fail "échelles différentes entre moteurs"
  # plancher = dernier palier PASSÉ, pas premier palier en échec
  [ "$(jq -r '.floor_mib' "$R/out/squeeze-es.json")" = 4096 ] \
    && ok "plancher ES = dernier palier passé (4096, pas 3584)" \
    || fail "plancher ES = $(jq -r '.floor_mib' "$R/out/squeeze-es.json")"
  [ "$(jq -r '.floor_mib' "$R/out/squeeze-surch.json")" = 3072 ] \
    && ok "plancher surch = dernier palier passé (3072)" \
    || fail "plancher surch = $(jq -r '.floor_mib' "$R/out/squeeze-surch.json")"
  [ "$(jq -r '.steps[-1].status' "$R/out/squeeze-es.json")" = fail ] \
    && ok "la descente s'arrête au premier palier en échec" \
    || fail "statut du dernier palier ES : $(jq -r '.steps[-1].status' "$R/out/squeeze-es.json")"
  [ "$(jq -r '.ratio' "$R/out/squeeze-summary.json")" = 0.75 ] \
    && ok "résumé : ratio surch/ES calculé (0,75 ; cible 0,50)" \
    || fail "ratio du résumé : $(jq -r '.ratio' "$R/out/squeeze-summary.json")"
  [ "$(jq -r '.engines.es.floor_mib' "$R/out/squeeze-summary.json")" = 4096 ] \
    && ok "résumé : plancher ES présent" || fail "résumé sans plancher ES"
  # fix3 (W1-07, complément) : le palier du cap de service vient de la jambe de
  # charge, en tête, comme sur la VM B.
  [ "$(jq -c '.steps[0] | [.cap_mib, .status, .from]' "$R/out/squeeze-surch.json")" = '[4608,"pass","load-leg"]' ] \
    && ok "palier de service 4608 MiB démontré par la jambe de charge (from: load-leg)" \
    || fail "palier de service : $(jq -c '.steps[0]' "$R/out/squeeze-surch.json")"
  # W1-07 : le délai du pilote n'est pas 300 s mais dérivé de la jambe mesurée.
  # Charge réduite = 20 % ; passes estimées (3 × 20 s + 2 × 30 s) × 20 % = 24 s,
  # délai = 2,5 × 24 = 60 s (le plancher SQUEEZE_MIN_TIMEOUT_S=5 ne joue pas).
  tmo=$(jq -r '[.steps[] | select(.from != "load-leg")][0].driver_timeout_s' "$R/out/squeeze-es.json")
  [ "${tmo:-0}" = 60 ] && ok "délai du pilote d'étranglement dérivé de la jambe mesurée = ${tmo}s" \
    || fail "délai du pilote d'étranglement : ${tmo}s (60 attendu)"
  # review-fix3 F3 : la cause d'arrêt est inscrite ; ici, un palier en échec.
  [ "$(jq -r '.stopped_by' "$R/out/squeeze-es.json")/$(jq -r '.stopped_by' "$R/out/squeeze-surch.json")" = fail/fail ] \
    && ok "stopped_by = fail pour les deux moteurs (plancher encadré par un palier en échec)" \
    || fail "stopped_by : es=$(jq -r '.stopped_by' "$R/out/squeeze-es.json") surch=$(jq -r '.stopped_by' "$R/out/squeeze-surch.json")"
  # review-fix3 F6 : _count relu après chaque redémarrage de palier.
  [ "$(jq -r '[.steps[] | select(.from != "load-leg") | .count] | all(. == 28917511)' "$R/out/squeeze-surch.json")" = true ] \
    && ok "_count relu à chaque palier surch ($(jq -c '[.steps[] | select(.from != "load-leg") | .count] | length' "$R/out/squeeze-surch.json") relevés)" \
    || fail "_count des paliers : $(jq -c '[.steps[] | .count]' "$R/out/squeeze-surch.json")"
fi
# Les deux moteurs reçoivent la même charge réduite.
[ -s "$R/out/squeeze-replay.json" ] && ok "charge réduite écrite une fois pour les deux moteurs" \
  || fail "charge réduite d'étranglement absente"

# W1-13 (fix3) : hits des SEULES passes mesurées, lus par le pilote autour de
# chaque passe ; le delta de jambe n'est plus amputé du nombre de requêtes du
# round informatif.
if [ -s "$R/out/cache-stats.jsonl" ]; then
  es=$(jq -s 'map(select(.engine == "es"))[0] // {}' "$R/out/cache-stats.jsonl")
  su=$(jq -s 'map(select(.engine == "surch"))[0] // {}' "$R/out/cache-stats.jsonl")
  [ "$(printf '%s' "$es" | jq -r '[.request_cache_hits, .source] | @tsv')" = "$(printf '0\tdriver-pass-probe')" ] \
    && ok "cache ES : 0 hit sur les passes mesurées (source : sonde du pilote)" \
    || fail "cache ES : $(printf '%s' "$es" | jq -c '{m:.request_cache_hits,s:.source}')"
  [ "$(printf '%s' "$es" | jq -r '.before.es_request_cache_hits | type')" = number ] \
    && ok "compteur ES lu sous son vrai nom (hit_count) : $(printf '%s' "$es" | jq -c '[.before.es_request_cache_hits,.after.es_request_cache_hits]')" \
    || fail "compteur ES null : $(printf '%s' "$es" | jq -c '.before')"
  [ "$(printf '%s' "$su" | jq -r '.measured_rounds_cache_hits')" = 0 ] \
    && ok "cache surch : 0 hit sur les passes mesurées" \
    || fail "cache surch : $(printf '%s' "$su" | jq -c '{m:.measured_rounds_cache_hits}')"
  [ "$(printf '%s' "$su" | jq -r '.after.prometheus_http_status')" = 200 ] \
    && ok "compteur surch absent/faible accepté seulement si /_prometheus_metrics répond 200" \
    || fail "statut prometheus : $(printf '%s' "$su" | jq -c '.after')"
fi

# fix3 : les fichiers que lit verdict.mjs, sous ses noms et ses schémas.
jq -e '.schema == "bench.cache-stats.v1" and (.legs | length) == 3 and all(.legs[]; .measured == true and (.request_cache_hits | type) == "number")' \
  "$R/out/cache-stats.json" >/dev/null 2>&1 \
  && ok "cache-stats.json au schéma du verdict (3 jambes mesurées)" || fail "cache-stats.json : $(jq -c '.' "$R/out/cache-stats.json" 2>/dev/null | head -c 300)"
jq -e --arg sha "$(sha256sum "$R/out/load-corpus.json" | cut -d' ' -f1)" '.schema == "bench.load-corpus.v1" and .sets == 50 and .sha256 == $sha' \
  "$R/out/load-corpus-provenance.json" >/dev/null 2>&1 \
  && ok "load-corpus-provenance.json (sets, sha256) écrit pour G0" || fail "load-corpus-provenance.json : $(cat "$R/out/load-corpus-provenance.json" 2>/dev/null)"

# fix3, tâche 2 : candidat e6d4355b, bascules non posées, digest inscrit.
grep -q 'campaign-v1/surch:sha-4a578ce' "$W/state/docker.log" \
  && ok "image mesurée : étiquette du manifeste (campaign-v1/surch:sha-4a578ce)" || fail "étiquette 4a578ce absente des appels docker"
if grep -E 'SURCH_(FUZZY_UNION|ORDERED_SORT)' "$W/state/nominal"/*/run.args >/dev/null 2>&1; then
  fail "une bascule surch passe à un conteneur : $(grep -lE 'SURCH_(FUZZY_UNION|ORDERED_SORT)' "$W/state/nominal"/*/run.args | head -2)"
else
  ok "aucun docker run ne porte SURCH_FUZZY_UNION/SURCH_ORDERED_SORT ($(ls "$W/state/nominal"/*/run.args 2>/dev/null | wc -l) lancements lus)"
fi
for t in es surch; do
  [ -e "$R/out/fair-ab/inherited-toggles.txt" ] && [ ! -s "$R/out/fair-ab/inherited-toggles.txt" ] \
    && ok "fair-ab.sh ($t) n'hérite d'aucune bascule surch" \
    || fail "fair-ab.sh hérite : $(cat "$R/out/fair-ab/inherited-toggles.txt" 2>/dev/null)"
  break
done
jq -e '.pinned.digest == "sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad"
       and .pinned.image_commit == "4a578ce48d089e908959acb196cd06e659dc34cd"
       and .tag == "campaign-v1/surch:sha-4a578ce"
       and .identity.id_matches_archive_config == true
       and .identity.id_matches_archive_manifest == false
       and .identity.revision_matches_commit == true
       and .toggles.all_containers_clean == true
       and (.toggles.stripped_from_runner_env | index("SURCH_FUZZY_UNION") != null)
       and (.toggles.stripped_from_runner_env | index("SURCH_ORDERED_SORT") != null)' \
  "$R/out/surch-image.json" >/dev/null 2>&1 \
  && ok "surch-image.json : digest épinglé, identité d'archive, révision 4a578ce, bascules retirées et absentes des conteneurs" \
  || fail "surch-image.json : $(jq -c '{tag,pinned,identity,toggles:(.toggles|{stripped_from_runner_env,all_containers_clean})}' "$R/out/surch-image.json" 2>/dev/null)"
grep -q 'SURCH_FUZZY_UNION' "$R/out/runner.log" 2>/dev/null || grep -q 'retirée' "$R/console.log" 2>/dev/null \
  && ok "le retrait des bascules est journalisé" || fail "retrait des bascules non journalisé"
grep -c 'PASS_PROBE=surch' "$W/state/nominal/tsx-env.log" 2>/dev/null | grep -qv '^0$' \
  && ok "pilote surch lancé avec PASS_PROBE=surch ($(grep -c 'PASS_PROBE=surch' "$W/state/nominal/tsx-env.log") fois), ES avec PASS_PROBE=es ($(grep -c 'PASS_PROBE=es ' "$W/state/nominal/tsx-env.log"))" \
  || fail "PASS_PROBE absent : $(head -3 "$W/state/nominal/tsx-env.log" 2>/dev/null)"

# fix3, tâche 4 : compteur du tri ordonné avant/après chaque jambe surch.
jq -e '.schema == "campaign-v1/ordered-sort" and .measured_legs_grew == true
       and ([.legs[] | select(.leg == "surch-load" or .leg == "surch-restored-load") | .grew] == [true, true])' \
  "$R/out/ordered-sort.json" >/dev/null 2>&1 \
  && ok "ordered-sort.json : le compteur a grandi sur surch-load et surch-restored-load ($(jq -c '[.legs[] | {leg,before,after}] | .[0:2]' "$R/out/ordered-sort.json"))" \
  || fail "ordered-sort.json : $(jq -c '.' "$R/out/ordered-sort.json" 2>/dev/null | head -c 400)"
[ "$(jq -s '[.[] | select(.moment == "before" and .value == 0 and .present == false and .http_status == 200)] | length' "$R/out/ordered-sort.jsonl")" -ge 1 ] \
  && ok "compteur absent avant le premier tri, lu 0 parce que HTTP 200" || fail "lecture du compteur absent : $(head -1 "$R/out/ordered-sort.jsonl")"

# W1-25 : _count avant ET après chaque jambe de charge.
[ "$(jq -s '[.[] | select(.leg | test("-load$"))] | length' "$R/out/counts.jsonl")" -ge 3 ] \
  && ok "_count relevé après chacune des 3 jambes de charge" \
  || fail "_count incomplet : $(jq -s '[.[].leg]' "$R/out/counts.jsonl")"

# W1-15 : le pilote, le générateur et l'échantillonneur sont épinglés.
[ -s "$W/state/nominal/taskset.log" ] \
  && ok "charges épinglées hors du cœur du moteur (W1-15) : $(head -1 "$W/state/nominal/taskset.log")" \
  || fail "aucun appel à taskset (W1-15)"
grep -q 'pin cpus (driver/sampler): 1-3' "$R/out/versions.txt" \
  && ok "épinglage inscrit dans versions.txt" || fail "épinglage absent de versions.txt"

# R12 : le schéma de restauration est valide et contrôlable hors campagne.
BENCH_OUT=$R/out BENCH_RUN=$R/run bash "$RUN_A" --check-restore-timing "$R/out/restore-timing.json" \
  > "$W/timing.log" 2>&1
[ $? -eq 0 ] && ok "restore-timing.json passe --check-restore-timing" \
  || fail "restore-timing.json refusé : $(cat "$W/timing.log")"
printf '{"schema":"campaign-v1/restore-timing","count":null,"expected":28917511,"restore_s":1,"first_query_s":1,"total_s":1}\n' \
  > "$W/timing-null.json"
BENCH_OUT=$R/out BENCH_RUN=$R/run bash "$RUN_A" --check-restore-timing "$W/timing-null.json" \
  > /dev/null 2>&1
[ $? -eq 1 ] && ok "un compte null est refusé (le verdict le verra OPEN)" \
  || fail "count null accepté par --check-restore-timing"

# W1-16 : le journal du runner part dans l'archive, avec la cause d'échec.
[ -s "$R/out/runner.log" ] && ok "journal du runner dans \$OUT (W1-16)" || fail "runner.log absent"

# W1-09 : poussée réelle (pack.sh réel) sous la bonne clé, puis pas d'extinction.
[ -s "$W/state/nominal/bucket/campaign-v1/results/a/DONE.json" ] \
  && ok "DONE.json poussé sous results/a/" \
  || fail "aucun DONE.json poussé : $(find "$W/state/nominal/bucket" -type f 2>/dev/null | head -3 | tr '\n' ' ')"
ls "$W/state/nominal/bucket/campaign-v1/results/a/" 2>/dev/null | grep -q '\.tar\.zst$' \
  && ok "tarball poussé sous results/a/" || fail "aucun tarball poussé"
[ -s "$W/state/nominal/poweroff.log" ] && fail "extinction alors que --no-poweroff" \
  || ok "aucune extinction (--no-poweroff respecté)"
# Le faux bucket porte les battements de cœur (W1-27).
[ -s "$W/state/nominal/bucket/campaign-v1/results/a/HEARTBEAT.json" ] \
  && ok "HEARTBEAT.json poussé à chaque phase (W1-27)" || fail "aucun battement de cœur poussé"

# ---------------------------------------------------------------------------
# 4b. cas 1b (fix3) : tri retombé sur le chemin _source, sonde du pilote absente
# ---------------------------------------------------------------------------
log "cas 1b : compteur du tri ordonné plat, pilote sans sonde par passe"
rc=$(run_run flat HOLD=200 FAKE_ORDERED_FLAT=1 FAKE_NO_PROBE=1 SQUEEZE_LADDER=4096)
RF=$W/root/flat
[ "$rc" = 0 ] && ok "run-a.sh sort en 0 (la campagne se termine, la preuve dit le défaut)" || fail "flat : code $rc"
jq -e '.measured_legs_grew == false' "$RF/out/ordered-sort.json" >/dev/null 2>&1 \
  && ok "ordered-sort.json : measured_legs_grew = false quand le compteur ne bouge pas" \
  || fail "flat ordered-sort.json : $(jq -c '{measured_legs_grew,legs}' "$RF/out/ordered-sort.json" 2>/dev/null)"
esf=$(jq -s 'map(select(.engine == "es"))[0] // {}' "$RF/out/cache-stats.jsonl")
[ "$(printf '%s' "$esf" | jq -r '[.request_cache_hits, .source] | @tsv')" = "$(printf '37\tleg-delta-upper-bound')" ] \
  && ok "sans sonde du pilote : delta de jambe ENTIER (37, majorant), plus de soustraction qui masque des hits" \
  || fail "repli du cache : $(printf '%s' "$esf" | jq -c '{m:.request_cache_hits,s:.source}')"

# Les arbres produits par le VRAI run-a.sh passent dans le VRAI verdict.mjs : la
# VM A doit fournir G0 (caches, corpus de charge), P1 (tri ordonné) et P3
# (planchers) sous les noms et schémas que le verdict lit.
for cas in nominal flat; do
  VR=$W/verdict-$cas
  rm -rf "$VR"; mkdir -p "$VR"
  cp -r "$W/root/$cas/out" "$VR/a"
  node "$B/verdict.mjs" --results "$VR" --criteres "$B/criteres.json" --out "$VR/sortie" > "$VR/verdict.log" 2>&1
  printf '%s\n' "$?" > "$VR/rc"
done
VN=$W/verdict-nominal/sortie/verdict.json
VF=$W/verdict-flat/sortie/verdict.json
ctl() { jq -r --arg g "$2" --arg n "$3" '.executions[] | select(.nom == "a") | .gates[$g].controles[] | select(.nom == $n) | .statut' "$1" 2>/dev/null; }
gate() { jq -r --arg g "$2" '.executions[] | select(.nom == "a") | .gates[$g].statut' "$1" 2>/dev/null; }
[ "$(ctl "$VN" G0 caches)" = PASS ] && ok "verdict sur l'arbre A : G0 caches PASS (cache-stats.json lu)" \
  || fail "verdict A, G0 caches = $(ctl "$VN" G0 caches) ($(tail -2 "$W/verdict-nominal/verdict.log"))"
[ "$(ctl "$VN" G0 corpus_charge)" = PASS ] && ok "verdict sur l'arbre A : G0 corpus_charge PASS" \
  || fail "verdict A, G0 corpus_charge = $(ctl "$VN" G0 corpus_charge)"
[ "$(ctl "$VN" P1 tri_ordonne)" = PASS ] && ok "verdict sur l'arbre A : P1 tri_ordonne PASS (compteur en hausse)" \
  || fail "verdict A, P1 tri_ordonne = $(ctl "$VN" P1 tri_ordonne)"
[ "$(ctl "$VF" P1 tri_ordonne)" = OPEN ] && [ "$(gate "$VF" P1)" = OPEN ] \
  && ok "verdict sur l'arbre « tri retombé » : P1 OPEN (tri_ordonne OPEN)" \
  || fail "verdict flat : P1 = $(gate "$VF" P1), tri_ordonne = $(ctl "$VF" P1 tri_ordonne)"
[ "$(ctl "$VF" G0 caches)" = FAIL ] \
  && ok "verdict flat : 37 hits majorants → G0 caches FAIL (jamais un PASS par soustraction)" \
  || fail "verdict flat, G0 caches = $(ctl "$VF" G0 caches)"
p3=$(jq -r '.executions[] | select(.nom == "a") | .gates.P3.controles[] | "\(.nom)=\(.statut)"' "$VN" 2>/dev/null | tr '\n' ' ')
case "$p3" in
  *plancher*OPEN*|*OPEN*plancher*) fail "verdict A : P3 lit mal les planchers mesurés par run-a.sh : $p3" ;;
  '') fail "verdict A : P3 absent" ;;
  *) ok "verdict A : P3 lit les planchers de run-a.sh ($p3)" ;;
esac

# ---------------------------------------------------------------------------
# 4c. cas 1c (W1-05) : runner lancé SANS HOME (cloud-init ne le pose pas)
# ---------------------------------------------------------------------------
log "cas 1c : HOME absent de l'environnement et de bench.env"
rc=$(RUN_NO_HOME=1 run_run nohome HOLD=200 SQUEEZE_LADDER=4096)
RH=$W/root/nohome
[ "$rc" = 0 ] && ok "run-a.sh sort en 0 sans HOME" || fail "sans HOME : code $rc ($(grep -m1 -i 'unbound\|non liée' "$RH/console.log"))"
grep -qi 'HOME.*unbound\|HOME.*non liée' "$RH/console.log" \
  && fail "HOME non lié quelque part : $(grep -m1 -i 'unbound\|non liée' "$RH/console.log")" \
  || ok "aucune « HOME: unbound variable » dans la chaîne runner → harnais"
[ "$(cat "$RH/out/fair-ab/fab-home.txt" 2>/dev/null)" = /root ] \
  && ok "fair-ab.sh reçoit HOME=/root sous set -u (W1-05)" || fail "HOME vu par fair-ab : « $(cat "$RH/out/fair-ab/fab-home.txt" 2>/dev/null) »"
[ -s "$RH/out/pack/DONE.json" ] || ls "$RH/out/pack/"*.json >/dev/null 2>&1 \
  && ok "emballage atteint sans HOME ($(ls "$RH/out/pack" 2>/dev/null | grep json | tr '\n' ' '))" || fail "aucun marqueur sans HOME"

# ---------------------------------------------------------------------------
# 4d. review-fix3 : contrat de fichiers (F1), env surch (F10b), sentinelle (F4)
# ---------------------------------------------------------------------------
R=$W/root/nominal
jq -e '.schema == "bench.counts.v1" and .expected == 28917511 and (.checks | length) >= 4
       and all(.checks[]; .expected == 28917511 and (.leg | test("squeeze") | not))' "$R/out/counts.json" >/dev/null 2>&1 \
  && ok "counts.json : checks {engine, index, leg, count, expected}, paliers d'étranglement exclus (F1)" \
  || fail "counts.json : $(jq -c '{expected, n:(.checks|length), legs:[.checks[].leg]}' "$R/out/counts.json" 2>/dev/null)"
jq -e '.schema == "bench.memoire.v1" and (.conteneurs | has("fairab-es") and has("fairab-surch") and has("fairab-restore"))
       and ((.hote | keys | length) > 0)' "$R/out/memoire.json" >/dev/null 2>&1 \
  && ok "memoire.json écrit par le runner : 3 conteneurs fair-ab, hôte groupé par phase (F1)" \
  || fail "memoire.json : $(jq -c '{c:(.conteneurs|keys), h:(.hote|keys)}' "$R/out/memoire.json" 2>/dev/null; head -c 300 "$R/out/memoire.err" 2>/dev/null)"
jq -e '.mismatches == 0' "$R/out/manifest-check.json" >/dev/null 2>&1 \
  && ok "manifest-check.json = bilan manifest-verify, 0 écart (F1)" \
  || fail "manifest-check.json : $(jq -c '{mismatches, details}' "$R/out/manifest-check.json" 2>/dev/null | head -c 300)"
rargs=$W/state/nominal/fairab-restore/run.args
for v in SURCH_DATA_DIR SURCH_FLUSH_BUDGET_BYTES SURCH_MERGE_FANIN SURCH_MERGE_MAX_DOCS SURCH_DENSIFY_BUDGET_DOCS SURCH_POSTINGS_DISK SURCH_SOURCE_COMPRESS; do
  grep -q -- "-e $v=" "$rargs" 2>/dev/null || { fail "conteneur restauré sans $v (F10b)"; continue; }
done
grep -q -- '-e SURCH_FLUSH_BUDGET_BYTES=268435456' "$rargs" 2>/dev/null \
  && ok "conteneur restauré : env validé complet, budgets d'indexation compris (F10b)" || true
grep -q -- '-e SURCH_DATA_DIR=/tmp/data' "$W/state/nominal/fairab-surch/run.args" 2>/dev/null \
  && ok "palier d'étranglement surch : SURCH_DATA_DIR explicite (F6)" || fail "palier surch sans SURCH_DATA_DIR explicite"
jq -e '.env.all_containers_complete == true' "$R/out/surch-image.json" >/dev/null 2>&1 \
  && ok "surch-image.json : env.all_containers_complete = true (noms relus dans chaque conteneur)" \
  || fail "surch-image.json env : $(jq -c '.env' "$R/out/surch-image.json" 2>/dev/null)"
grep -q '^DONE ' "$R/run/pushed" 2>/dev/null \
  && ok "sentinelle RUN/pushed écrite après la poussée (lue par stop.sh, F4/F12)" || fail "sentinelle pushed absente"
grep -qE 'dmesg --time-format=iso|time-format' "$RUN_A" && ok "dmesg-oom.txt horodaté ISO (F2)" || fail "dmesg sans horodatage ISO"

# review-fix3 F1 (fix 5) : l'arbre du VRAI runner passe dans le VRAI verdict avec
# G0 lisible : manifeste, comptes, caps, hôte, écarts, caches, corpus de charge.
for c in digests_corpus counts caps_es_cpu caps_surch_cpu ecarts_echantillonnage corpus_charge caches; do
  st=$(ctl "$VN" G0 "$c")
  [ "$st" = PASS ] && ok "verdict A (arbre du runner) : G0 $c PASS" || fail "verdict A : G0 $c = ${st:-absent}"
done
[ "$(jq -r '[.executions[] | select(.nom == "a") | .gates.G0.controles[] | select(.nom | test("^(steal|mem_disponible)_")) | .statut] | (length > 0 and all(. == "PASS"))' "$VN")" = true ] \
  && ok "verdict A : steal et MemAvailable lus par phase (PASS)" \
  || fail "verdict A : hôte $(jq -c '[.executions[] | select(.nom == "a") | .gates.G0.controles[] | select(.nom | test("^(steal|mem_disponible)_")) | {nom, statut}]' "$VN")"

# ---------------------------------------------------------------------------
# 4e. review-fix3 F3/F5/F6 : causes d'arrêt de la descente
# ---------------------------------------------------------------------------
log "cas 1d : hold trop court pour un palier (F5) → stopped_by hold, majorant"
rc=$(run_run sq-hold HOLD=200 SQUEEZE_LADDER="4096 3584")
RS=$W/root/sq-hold
[ "$rc" = 0 ] && ok "sq-hold : run-a.sh sort en 0" || fail "sq-hold : code $rc"
jq -e '.stopped_by == "hold" and (.steps | length) == 1 and .steps[0].from == "load-leg"' "$RS/out/squeeze-es.json" >/dev/null 2>&1 \
  && ok "aucun palier lancé quand T_READY + délai + 60 s dépasse la fin du hold ; stopped_by = hold" \
  || fail "sq-hold : $(jq -c '{stopped_by, steps:[.steps[] | [.cap_mib, .status]]}' "$RS/out/squeeze-es.json" 2>/dev/null)"

log "cas 1e : palier lent (F3) → la descente s'arrête, stopped_by slow"
rc=$(run_run sq-slow HOLD=400 T_READY=5 SQUEEZE_MIN_TIMEOUT_S=5 FAKE_SQUEEZE_SLOW="surch:3072")
RS=$W/root/sq-slow
jq -e '.stopped_by == "slow" and .floor_mib == 3584 and .steps[-1].cap_mib == 3072 and .steps[-1].status == "slow"' "$RS/out/squeeze-surch.json" >/dev/null 2>&1 \
  && ok "palier lent à 3072 : descente arrêtée, plancher 3584 (jamais un passage sous un palier qui n'a pas servi)" \
  || fail "sq-slow : $(jq -c '{stopped_by, floor_mib, steps:[.steps[] | [.cap_mib, .status]]}' "$RS/out/squeeze-surch.json" 2>/dev/null)"

log "cas 1f : index vide après redémarrage (F6) → palier invalid"
rc=$(run_run sq-count HOLD=400 T_READY=5 SQUEEZE_MIN_TIMEOUT_S=5 FAKE_EMPTY_AFTER_RESTART=1)
RS=$W/root/sq-count
jq -e '.stopped_by == "invalid" and .steps[1].status == "invalid" and .steps[1].count == 0 and .floor_mib == 4608' "$RS/out/squeeze-surch.json" >/dev/null 2>&1 \
  && ok "_count 0 après redémarrage : palier invalid, descente arrêtée, aucun plancher sous le cap de service" \
  || fail "sq-count : $(jq -c '{stopped_by, floor_mib, steps:[.steps[] | [.cap_mib, .status, .count]]}' "$RS/out/squeeze-surch.json" 2>/dev/null)"
grep -q 'squeeze' <(jq -r '.checks[].leg' "$RS/out/counts.json" 2>/dev/null) \
  && fail "un compte de palier entre dans counts.json (G0)" || ok "le compte du palier invalide reste hors de G0 (counts.json)"

# ---------------------------------------------------------------------------
# 4f. review-fix3 F4 : échéance pendant une jambe longue AU PREMIER PLAN
# ---------------------------------------------------------------------------
log "cas 1g : échéance pendant une jambe de charge de 150 s au premier plan"
t_fg=$(date -u +%s)
rc=$(run_run deadline-fg HOLD=60 FAKE_TSX_SLEEP=150 RUN_A_DEADLINE_S=30 BOOT_EPOCH="$(date -u +%s)")
d_fg=$(( $(date -u +%s) - t_fg ))
RD=$W/root/deadline-fg
[ "$rc" = 143 ] && ok "TERM du veilleur : code 143" || fail "deadline-fg : code $rc (143 attendu)"
[ "$d_fg" -lt 90 ] && ok "PARTIAL en ${d_fg}s pour une échéance à 30 s (la jambe de 150 s est coupée, pas attendue)" \
  || fail "deadline-fg : ${d_fg}s — le trap a attendu la fin de la commande au premier plan"
[ -s "$W/state/deadline-fg/bucket/campaign-v1/results/a/PARTIAL.json" ] \
  && ok "PARTIAL poussé : $(jq -r '.reason' "$W/state/deadline-fg/bucket/campaign-v1/results/a/PARTIAL.json")" \
  || fail "deadline-fg : aucun PARTIAL poussé"
grep -q '"phase":"es-load"' "$RD/out/phases.ndjson" 2>/dev/null && ! grep -q '"phase":"surch-index"' "$RD/out/phases.ndjson" \
  && ok "l'échéance est tombée PENDANT es-load (jambe au premier plan)" || fail "deadline-fg : phases $(jq -r '.phase' "$RD/out/phases.ndjson" 2>/dev/null | tr '\n' ' ')"
# exec-rehearsal (L1) : après la sortie en erreur, plus aucun processus du cas —
# ni veilleur, ni sampler, ni fair-ab en hold (ni leurs `sleep`).
restants() {
  local out=$1 p liste=''
  sleep 1
  for p in $(pgrep -u "$(id -u)" 2>/dev/null); do
    [ "$p" = "$" ] && continue
    tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -qx "BENCH_OUT=$out" \
      && liste="$liste $p:$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | cut -c1-60)"
  done
  printf '%s' "$liste"
}
rest=$(restants "$RD/out")
[ -z "$rest" ] && ok "sortie sur échéance : aucun veilleur, sampler ni fair-ab survivant" \
  || fail "processus survivants après la sortie :$rest"
grep -q 'sampler arrêté' "$RD/out/runner.log" && ok "sampler arrêté avant l'emballage (journal)" \
  || fail "sampler non arrêté sur la sortie anormale"

log "cas 1h : stop.sh tient le verrou (F4) → le runner n'emballe pas"
mkdir -p "$W/root/locked/run"
( exec 9>>"$W/root/locked/run/stop.lock"; flock -n 9 && sleep 120 ) &
lock_pid=$!
sleep 0.5
rc=$(run_run locked HOLD=200 SQUEEZE_LADDER=4096)
pkill -P "$lock_pid" sleep 2>/dev/null; kill "$lock_pid" 2>/dev/null || true
RL=$W/root/locked
grep -q "stop.sh tient" "$RL/out/runner.log" 2>/dev/null \
  && ok "finalize voit le verrou de stop.sh et s'abstient" || fail "locked : le runner n'a pas vu le verrou"
[ -e "$W/state/locked/bucket/campaign-v1/results/a/DONE.json" ] \
  && fail "locked : le runner a poussé alors que stop.sh tenait le verrou (double poussée)" \
  || ok "aucune poussée du runner pendant que stop.sh tient le verrou"

log "cas 1i : verrou impossible à ouvrir (L1) → le runner emballe quand même"
mkdir -p "$W/root/lockdir/run/stop.lock"
rc=$(run_run lockdir HOLD=200 SQUEEZE_LADDER=4096)
[ "$rc" = 0 ] && ok "lockdir : run-a.sh sort en 0" || fail "lockdir : code $rc"
grep -q "impossible à ouvrir : emballage sans verrou" "$W/root/lockdir/out/runner.log" 2>/dev/null \
  && [ -s "$W/state/lockdir/bucket/campaign-v1/results/a/DONE.json" ] \
  && ok "verrou non ouvrable : emballage et poussée DONE quand même (pas d'abstention)" \
  || fail "lockdir : $(grep -c 'tient\|impossible' "$W/root/lockdir/out/runner.log" 2>/dev/null) / $(ls "$W/state/lockdir/bucket/campaign-v1/results/a" 2>/dev/null | tr '\n' ' ')"

log "cas 1j : S3_PREFIX absent de l'environnement et de bench.env (L1)"
rc=$(RUN_NO_PREFIX=1 run_run noprefix HOLD=200 SQUEEZE_LADDER=4096)
[ "$rc" = 0 ] && ok "sans S3_PREFIX : run-a.sh sort en 0 (défaut campaign-v1)" || fail "sans S3_PREFIX : code $rc"
grep -q 'S3_PREFIX: unbound' "$W/root/noprefix/console.log" "$W/root/noprefix/out/runner.log" 2>/dev/null \
  && fail "S3_PREFIX non lié sous set -u" || ok "aucun « S3_PREFIX: unbound variable »"
[ -s "$W/state/noprefix/bucket/campaign-v1/results/a/DONE.json" ] && ok "DONE poussé sous campaign-v1/results/a/" \
  || fail "sans S3_PREFIX : $(find "$W/state/noprefix/bucket" -name '*.json' 2>/dev/null | head -3 | tr '\n' ' ')"

# ---------------------------------------------------------------------------
# 5. cas 2 : échec DANS une fonction -> PARTIAL poussé (W1-02)
# ---------------------------------------------------------------------------
log "cas 2 : fair-ab meurt avant son hold (trap ERR/EXIT)"
rc=$(run_run fab-die HOLD=200 FAKE_FAB=die)
R=$W/root/fab-die
[ "$rc" = 1 ] && ok "échec propagé (code 1)" || fail "code de sortie $rc (1 attendu)"
if [ -s "$W/state/fab-die/bucket/campaign-v1/results/a/PARTIAL.json" ]; then
  ok "PARTIAL.json poussé malgré l'échec (W1-02)"
  r=$(jq -r '.reason' "$W/state/fab-die/bucket/campaign-v1/results/a/PARTIAL.json")
  case "$r" in
    *fair-ab*) ok "la cause est nommée : '$r'" ;;
    *) fail "cause imprécise : '$r'" ;;
  esac
else
  fail "aucun PARTIAL poussé : les preuves restent sur le disque (défaut W1-02)"
fi
[ -s "$R/out/pack/PARTIAL.json" ] && ok "marqueur PARTIAL aussi écrit localement" \
  || fail "PARTIAL.json absent de \$OUT/pack"
[ -s "$W/state/fab-die/poweroff.log" ] && fail "extinction demandée malgré --no-poweroff" \
  || ok "pas d'extinction"
rest=$(restants "$R/out")
[ -z "$rest" ] && ok "fair-ab mort avant le hold : aucun veilleur ni sampler survivant" \
  || fail "processus survivants après la sortie :$rest"

# ---------------------------------------------------------------------------
# 6. cas 3 : échantillonneur mort au démarrage (W1-04/W1-20)
# ---------------------------------------------------------------------------
log "cas 3 : échantillonneur mort (bit d'exécution perdu, W1-04/W1-20)"
rc=$(run_run sampler-dead HOLD=200 FAKE_SAMPLER=dead)
[ "$rc" = 1 ] && ok "run-a.sh refuse de continuer sans échantillonneur" \
  || fail "code $rc : un sampler mort passe inaperçu"
grep -q 'sampler mort' "$W/root/sampler-dead/out/runner.log" 2>/dev/null \
  && ok "la raison nomme l'échantillonneur" || fail "raison du sampler absente du journal"
[ -s "$W/state/sampler-dead/bucket/campaign-v1/results/a/PARTIAL.json" ] \
  && ok "PARTIAL poussé pour un sampler mort" || fail "aucun PARTIAL poussé"

# ---------------------------------------------------------------------------
# 7. cas 4 : échéance atteinte -> veilleur, TERM, PARTIAL (W1-08)
# ---------------------------------------------------------------------------
log "cas 4 : échéance de la couche 2 (veilleur)"
# BOOT_EPOCH : sur une VM, T0 est le démarrage ; ici on l'ancre à maintenant
# pour que l'échéance soit dans 12 s au lieu d'être déjà passée.
rc=$(run_run deadline HOLD=200 FAKE_FAB=hang RUN_A_DEADLINE_S=12 BOOT_EPOCH="$(date -u +%s)")
R=$W/root/deadline
[ "$rc" = 143 ] && ok "le veilleur a terminé le runner par TERM (code 143)" \
  || fail "code $rc (143 attendu)"
grep -q 'veilleur : échéance atteinte' "$R/out/runner.log" 2>/dev/null \
  && ok "veilleur : échéance atteinte inscrite au journal" || fail "le veilleur n'a pas parlé"
if [ -s "$W/state/deadline/bucket/campaign-v1/results/a/PARTIAL.json" ]; then
  r=$(jq -r '.reason' "$W/state/deadline/bucket/campaign-v1/results/a/PARTIAL.json")
  case "$r" in
    *deadline*|*échéance*) ok "PARTIAL poussé avec la raison d'échéance : '$r'" ;;
    *) ok "PARTIAL poussé, raison : '$r'" ;;
  esac
else
  fail "échéance atteinte sans PARTIAL poussé : les preuves restent sur le disque"
fi
[ "$(cat "$R/run/stop-reason" 2>/dev/null)" ] && ok "stop-reason écrit par le veilleur" \
  || fail "stop-reason absent"

# ---------------------------------------------------------------------------
# 8. cas 5 : aucune poussée possible -> pas d'extinction (W1-09)
# ---------------------------------------------------------------------------
log "cas 5 : poussée impossible (s5cmd et curl en échec)"
touch "$W/state/push-fail/s5cmd-fail" 2>/dev/null || true
mkdir -p "$W/state/push-fail" && touch "$W/state/push-fail/s5cmd-fail" "$W/state/push-fail/fail-put"
rc=$(run_run push-fail HOLD=200)
R=$W/root/push-fail
[ "$rc" = 1 ] && ok "run-a.sh sort en 1 quand rien n'a pu être poussé" \
  || fail "code $rc (1 attendu)"
[ -s "$R/out/pack/FAILED.json" ] && ok "FAILED.json écrit localement" || fail "FAILED.json absent"
[ -s "$W/state/push-fail/poweroff.log" ] \
  && fail "extinction demandée alors que rien n'était poussé (défaut W1-09)" \
  || ok "aucune extinction : la VM reste lisible par un opérateur (W1-09)"
grep -q 'PAS d.extinction' "$R/out/runner.log" 2>/dev/null \
  && ok "le journal explique l'absence d'extinction" || fail "décision d'extinction non journalisée"

# ---------------------------------------------------------------------------
# 9. contrat de la recette elle-même
# ---------------------------------------------------------------------------
bash -n "$RUN_A" && ok "bash -n run-a.sh" || fail "bash -n run-a.sh"

# ---- cas L1 (exec-rehearsal) : valeurs de restore-timing.json --------------
log "cas L1 : restore-timing — chaque --argjson est un entier ou null"
fn_rt=$(sed -n '/^entier_ou_null() {/,/^}/p;/^restore_peak_bytes() {/,/^}/p' "$B/run-a.sh")
v1=$(bash -c "$fn_rt"'; entier_ou_null "$(printf "6573458\nnull")"')
v2=$(bash -c "$fn_rt"'; entier_ou_null 6573458')
v3=$(bash -c "$fn_rt"'; entier_ou_null ""')
[ "$v1" = null ] && [ "$v2" = 6573458 ] && [ "$v3" = null ] \
  && ok "« total\nnull » (du sorti en 1 après son total) → null ; entier → entier ; vide → null" || fail "entier_ou_null : '$v1' '$v2' '$v3'"
v4=$(PATH="$W/bin:$PATH" bash -c "$fn_rt"'; restore_peak_bytes conteneur-inexistant-rehearsal')
[ "$v4" = null ] && ok "pic mémoire d'un conteneur absent : null (jamais un texte d'erreur)" || fail "restore_peak_bytes : '$v4'"
jq -n --argjson c "$v2" --argjson d "$v1" --argjson p "$v4" '{c:$c,d:$d,p:$p}' >/dev/null 2>&1 \
  && ok "jq --argjson accepte les trois valeurs (plus de « invalid JSON text »)" || fail "jq refuse encore"

if [ "$RC" -eq 0 ]; then
  printf 'PASS run-a.test.sh (%s)\n' "$W"
else
  printf 'FAIL run-a.test.sh — voir %s\n' "$W"
fi
exit "$RC"
