#!/usr/bin/env bash
# sampler.test.sh — recette du sampler (B3, plan §3).
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B3, done-check).
#
#   ./sampler.test.sh            lance le sampler, sature un conteneur, vérifie
#
# Ce que la recette prouve, dans l'ordre du plan :
#   - au moins 8 passages échantillonnés pour le conteneur ;
#   - `anon` > 0 (la mémoire non récupérable est bien lue, pas une constante) ;
#   - `oom_kill` = 1 après la saturation : le compteur cgroup v2 est suivi ;
#   - `cpuset` = 0 : le cap CPU réellement appliqué est relevé ;
#   - les lignes produites passent `sampler.sh --check` (mêmes champs que ceux
#     attendus par memoire.mjs, B11).
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/. Seul le
# conteneur `bench-samplertest` est créé, et il est supprimé à la sortie.
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
OUT=${OUT:-$BENCH_CACHE/campaign-v1/test-sampler}
NAME=bench-samplertest
INTERVAL=${INTERVAL:-0.2}

log() { printf '[sampler.test] %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
ok() { printf 'ok     %s\n' "$*"; }
RC=0

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  if [ -n "${SAMPLER_PID:-}" ] && kill -0 "$SAMPLER_PID" 2>/dev/null; then
    kill "$SAMPLER_PID" 2>/dev/null || true
    wait "$SAMPLER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

command -v docker >/dev/null || { printf 'docker requis\n' >&2; exit 2; }
docker image inspect alpine:3 >/dev/null 2>&1 || timeout 300 docker pull alpine:3 >/dev/null 2>&1 \
  || { printf 'image alpine:3 indisponible\n' >&2; exit 2; }

# Repartir propre : un conteneur ou un marqueur d'un passage précédent fausse
# la lecture du dernier tick.
docker rm -f "$NAME" >/dev/null 2>&1 || true
rm -rf "$OUT"
mkdir -p "$OUT/run"
printf 'sampler-test\n' > "$OUT/phase"

log "démarrage du sampler (intervalle ${INTERVAL}s, sortie $OUT/sampler.ndjson)"
"$B/sampler.sh" --out "$OUT" --interval "$INTERVAL" --container-regex "^$NAME$" &
SAMPLER_PID=$!
sleep 1

# Le générateur d'OOM doit laisser le PID 1 du conteneur vivant : un cgroup v2
# disparaît dès que le conteneur sort, et `oom_kill` redeviendrait illisible.
# D'où le doublement de chaîne en tâche de fond, à côté d'un `sleep` : le noyau
# tue l'alloueur, le conteneur reste up, le compteur reste à 1 et l'échantillon
# final le voit. `tail /dev/zero` seul sortait trop vite pour être échantillonné.
log "conteneur $NAME : 128m, swap 128m, cpuset 0, saturation mémoire en tâche de fond"
timeout 60 docker run -d --name "$NAME" --memory 128m --memory-swap 128m --cpuset-cpus 0 \
  alpine:3 sh -c 'sleep 45 & (v=x; while :; do v="$v$v"; done) & sleep 40' >/dev/null \
  || { fail "docker run impossible"; exit 1; }

# On attend l'OOM plutôt que la sortie du conteneur (qui ne vient pas).
FILE=$OUT/sampler.ndjson
OOM_SEEN=0
for _ in $(seq 1 120); do
  if grep -q '"oom_kill":1' "$FILE" 2>/dev/null; then OOM_SEEN=1; break; fi
  sleep 0.5
done
OOM_FLAG=$(docker inspect -f '{{.State.OOMKilled}}' "$NAME" 2>/dev/null || echo inconnu)
# Le conteneur survit à l'OOM (PID 1 = sleep) : on continue d'échantillonner
# quelques secondes, sinon la recette ne verrait que les 2-3 passages d'avant la
# saturation et ne prouverait pas la continuité du relevé.
sleep 5
: > "$OUT/run/stop"
wait "$SAMPLER_PID" 2>/dev/null || true
SAMPLER_PID=

[ -s "$FILE" ] || { fail "aucune ligne écrite"; exit 1; }
TOTAL=$(wc -l < "$FILE")
NSAMPLE=$(grep -c "\"container\":\"$NAME\"" "$FILE" || true)
HOST=$(grep -c '"kind":"host"' "$FILE" || true)
log "$TOTAL lignes, $NSAMPLE pour $NAME, $HOST lignes hôte"

if [ "$NSAMPLE" -ge 8 ]; then ok "passages échantillonnés : $NSAMPLE (>= 8)"; else fail "passages = $NSAMPLE (< 8)"; fi
if [ "$HOST" -ge 8 ]; then ok "lignes hôte : $HOST"; else fail "lignes hôte = $HOST (< 8)"; fi

last_field() {
  grep "\"container\":\"$NAME\"" "$FILE" | tail -1 | sed -n "s/.*\"$1\":\\(\"[^\"]*\"\\|[0-9.]*\\).*/\\1/p" | tr -d '"'
}
ANON_MAX=$(grep "\"container\":\"$NAME\"" "$FILE" | sed -n 's/.*"anon":\([0-9]*\).*/\1/p' | sort -n | tail -1)
ANON_MAX=${ANON_MAX:-0}
if [ "$ANON_MAX" -gt 0 ]; then ok "anon max : $ANON_MAX octets (> 0)"; else fail "anon max = $ANON_MAX"; fi

CPUSET=$(last_field cpuset)
if [ "$CPUSET" = "0" ]; then ok "cpuset relevé : $CPUSET"; else fail "cpuset = '$CPUSET' (attendu 0)"; fi

OOMK_LAST=$(last_field oom_kill)
OOMK_MAX=$(grep "\"container\":\"$NAME\"" "$FILE" | sed -n 's/.*"oom_kill":\([0-9]*\).*/\1/p' | sort -n | tail -1)
OOMK_MAX=${OOMK_MAX:-0}
if [ "${OOMK_LAST:-0}" = "1" ]; then
  ok "oom_kill final : 1 (dernier passage échantillonné), OOMKilled=$OOM_FLAG"
elif [ "$OOMK_MAX" -ge 1 ]; then
  ok "oom_kill atteint $OOMK_MAX en cours d'échantillonnage (dernier passage : ${OOMK_LAST:-0}), OOMKilled=$OOM_FLAG"
else
  fail "oom_kill jamais observé (dernier ${OOMK_LAST:-0}, max $OOMK_MAX, OOMKilled=$OOM_FLAG)"
fi

if "$B/sampler.sh" --check "$FILE" > "$OUT/check.txt" 2>&1; then
  ok "sampler.sh --check : $(tail -1 "$OUT/check.txt")"
else
  fail "sampler.sh --check refuse ses propres lignes"
  sed -n '1,5p' "$OUT/check.txt"
fi

if [ "$RC" -eq 0 ]; then
  printf 'PASS sampler.test.sh (%d lignes, %s)\n' "$TOTAL" "$FILE"
else
  printf 'FAIL sampler.test.sh — voir %s\n' "$FILE"
fi
exit "$RC"
