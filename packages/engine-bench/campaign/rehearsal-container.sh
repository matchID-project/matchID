#!/usr/bin/env bash
# rehearsal-container.sh — répétition de démarrage dans une image PROPRE
# (`ubuntu:24.04`), avec un faux S3 local. Revue W1-14 : le chemin réseau de
# bootstrap.sh ne doit pas être exécuté pour la première fois sur la VM A.
#
#   ./rehearsal-container.sh [--keep]
#
# Ce que ça ajoute à `bootstrap.rehearsal.sh` (qui tourne sur la station) :
# l'image n'a ni node, ni jq, ni zstd, ni nos binaires — donc les dépendances
# implicites de bootstrap.sh apparaissent. Les API que l'image ne peut pas
# fournir (systemd, apt, docker, iptables, poweroff) restent factices : elles
# sont journalisées, ce qui permet d'affirmer ce que bootstrap.sh a demandé.
#
# Rien n'est écrit dans /tmp. Aucun secret réel : le s3.env de la répétition ne
# contient que des valeurs inventées. Aucune ressource cloud, aucun login.
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || true
fi
BENCH_CACHE=${BENCH_CACHE:?BENCH_CACHE introuvable}
BUNDLE=${BUNDLE_SRC:-$BENCH_CACHE/campaign-v1/bundle}
WORK=$BENCH_CACHE/campaign-v1/rehearsal-container
IMAGE=${IMAGE:-ubuntu:24.04}
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

die() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
note() { printf 'note   %s\n' "$*"; }

command -v docker >/dev/null || die "docker absent"
[ -s "$BUNDLE/manifest.json" ] || die "bundle introuvable : $BUNDLE"
timeout 60 docker image inspect "$IMAGE" >/dev/null 2>&1 || die "image $IMAGE absente (pull non autorisé sous 55 Go libres)"

free_gb=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')
[ "${free_gb:-0}" -ge 55 ] || die "espace libre sur / : ${free_gb} GB (< 55 GB) : pas de conteneur de répétition"
note "espace libre / : ${free_gb} GB"

mkdir -p "$WORK" 2>/dev/null || true
# Le conteneur tourne en root (apt-get, /opt/toolchain) : ses fichiers
# n'appartiennent pas à la station et `rm -rf` échoue au tour suivant. On les
# enlève depuis un conteneur jetable de la même image — sans sudo, et sans
# toucher autre chose que le répertoire de travail de la répétition.
if [ ! -w "$WORK" ] || [ -n "$(find "$WORK" ! -user "$(id -u)" -print -quit 2>/dev/null)" ]; then
  note "travail précédent appartenu à root (conteneur) : nettoyage par conteneur jetable"
  timeout 300 docker run --rm -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
    -v "$BENCH_CACHE/campaign-v1:/cache" "$IMAGE" \
    bash -c 'rm -rf /cache/rehearsal-container && mkdir -p /cache/rehearsal-container &&
             chown -R "$HOST_UID:$HOST_GID" /cache/rehearsal-container' >/dev/null 2>&1 \
    || die "nettoyage du travail impossible"
fi
rm -rf "${WORK:?}"/* 2>/dev/null || true
chmod 777 "$WORK" 2>/dev/null || true

# Le corpus n'est pas servi et les images ne sont pas nécessaires : le bundle
# est monté en lecture seule, la répétition ne lit que manifest.json,
# toolchain.tar.zst et inputs/.
set -o pipefail
{
  printf 'set -e\n'
  printf 'export DEBIAN_FRONTEND=noninteractive\n'
  printf 'apt-get update -qq\n'
  # Ce que la station fournit et que l'image n'a pas. L'étape `packages` de
  # bootstrap.sh est factice ici (pas de systemd, pas de docker réel), donc ce
  # sont ces paquets-là qui rendent la répétition possible — pas ceux de la VM.
  printf 'apt-get install -y -qq --no-install-recommends jq curl zstd ca-certificates tar gzip util-linux procps >/dev/null\n'
  # Outillage réel du bundle (node 22, tsx, s5cmd) : le même que la VM télécharge.
  printf 'mkdir -p /opt/toolchain && tar --zstd -xf /bundle/toolchain.tar.zst -C /opt/toolchain\n'
  printf 'export PATH=/opt/toolchain/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n'
  printf 'node --version\n'
  printf 'cd /cache\n'
  # La répétition rend les fichiers du travail à la station : le conteneur
  # tourne en root, et un `rm -rf` de la station échouerait au tour suivant.
  printf 'set +e\n'
  printf 'BENCH_CACHE=/cache BUNDLE_SRC=/bundle bash /bench/bootstrap.rehearsal.sh --work /cache/rehearsal-container\n'
  printf 'rc=$?\n'
  printf 'chown -R "${HOST_UID:-0}:${HOST_GID:-0}" /cache/rehearsal-container 2>/dev/null || true\n'
  printf 'exit $rc\n'
} > "$WORK/entry.sh"
chmod 755 "$WORK/entry.sh"

note "image $IMAGE, bundle $BUNDLE (lecture seule), travail $WORK"
set +e
timeout 2400 docker run --rm \
  --name bench-rehearsal-boot \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  -v "$B:/bench:ro" \
  -v "$BUNDLE:/bundle:ro" \
  -v "$BENCH_CACHE/campaign-v1:/cache" \
  -w /cache \
  "$IMAGE" bash /cache/rehearsal-container/entry.sh 2>&1 | tee "$WORK/container.log"
rc=${PIPESTATUS[0]}
set -e

[ "$KEEP" = "1" ] || rm -f "$WORK/entry.sh"
if [ "$rc" -eq 0 ]; then
  printf 'PASS rehearsal-container.sh (%s)\n' "$WORK"
else
  printf 'FAIL rehearsal-container.sh (rc=%s) — voir %s/container.log\n' "$rc" "$WORK"
fi
exit "$rc"
