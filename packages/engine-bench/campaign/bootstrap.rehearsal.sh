#!/usr/bin/env bash
if [[ ${BENCH_PROFILE:-} == reframe ]]; then
  exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/rehearse.mjs" --launch "$@"
fi
# bootstrap.rehearsal.sh — répétition de démarrage : exécute bootstrap.sh pour
# de vrai, hors VM, contre un S3 local et des binaires factices.
#
#   BUNDLE_SRC=<bundle> ./bootstrap.rehearsal.sh [--s3-url URL] [--work DIR] [--keep]
#   BUNDLE_SRC=<bundle M> ./bootstrap.rehearsal.sh --slot=m-build-w30 [--case=<cas>]
#       démarrage d'un slot de la flotte M et sentinelle anti-silence : voir
#       bootstrap-slot.rehearsal.sh (cas, attentes, mesures).
#
# Pourquoi (revue W1-14) : le chemin réseau de bootstrap.sh (listage signé,
# téléchargement de l'outillage par curl sigv4, `s5cmd cp` des entrées,
# manifest-verify, `docker load`, battement BOOT) n'était exercé pour la
# première fois que sur la vraie VM. Ici il tourne dans un conteneur (host-guard.sh
# refuse la station depuis l'incident du 22/12/2026) :
#   - le bucket est `fake-s3.mjs` (GET/PUT/ListObjectsV2, sans authentification) ;
#   - l'outillage est le vrai `toolchain.tar.zst` du bundle, donc le vrai
#     `s5cmd` et le vrai `node` font le travail ;
#   - seules les API que la station ne peut pas fournir sont factices :
#     systemd (`systemctl`, `systemd-run`), apt, docker, iptables, `id`,
#     `poweroff`. Chacune journalise ses arguments, ce qui permet d'affirmer
#     ce que bootstrap.sh a réellement demandé.
# Le même script tourne dans un conteneur `ubuntu:24.04` (mode `--s3-url`,
# avec le serveur S3 lancé sur l'hôte et `--network=host`), ce qui couvre le
# cas « image propre, sans nos binaires » : voir exec-fix2-w1-report.md.
#
# Rien n'est écrit dans /tmp. Aucune valeur de secret : le fichier s3.env de la
# répétition ne contient que des valeurs factices.
set -uo pipefail
export LC_ALL=C

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || true
fi
BENCH_CACHE=${BENCH_CACHE:?BENCH_CACHE introuvable : passer BENCH_CACHE=...}
BUNDLE_SRC=${BUNDLE_SRC:-$BENCH_CACHE/campaign-v1/bundle}
W=$BENCH_CACHE/campaign-v1/rehearsal-boot
S3_URL=
KEEP=0
SLOT=
CASES=

while [ $# -gt 0 ]; do
  case "$1" in
    --s3-url=*) S3_URL=${1#*=} ;;
    --s3-url) shift; S3_URL=${1:-} ;;
    --work=*) W=${1#*=} ;;
    --work) shift; W=${1:-} ;;
    --keep) KEEP=1 ;;
    --slot=*) SLOT=${1#*=} ;;
    --case=*) CASES=${1#*=} ;;
    -h|--help) sed -n '2,30p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) printf 'option inconnue : %s\n' "$1" >&2; exit 2 ;;
  esac
  shift
done

RC=0
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
skip() { printf 'skip   %s\n' "$*"; }
note() { printf 'note   %s\n' "$*"; }

[ -f "$BUNDLE_SRC/manifest.json" ] || { printf 'bundle introuvable : %s/manifest.json\n' "$BUNDLE_SRC" >&2; exit 2; }
[ -f "$BUNDLE_SRC/toolchain.tar.zst" ] || { printf 'outillage introuvable dans %s\n' "$BUNDLE_SRC" >&2; exit 2; }

rm -rf "$W"
mkdir -p "$W/s3/campaign-v1/inputs" "$W/fakebin" "$W/log" "$W/home" "$W/vm"
S3R=$W/s3
LOGD=$W/log
export FAKEBIN=$W/fakebin FAKELOG=$LOGD

# ---- 1. binaires factices ---------------------------------------------------
mkfake() {
  local name=$1
  cat > "$FAKEBIN/$name"
  chmod 755 "$FAKEBIN/$name"
}
mkfake id <<'EOF'
#!/usr/bin/env bash
# id -u : bootstrap.sh exige root (apt, docker, systemd-run) ; la répétition
# n'a pas de root et n'en a pas besoin, tout ce qui le demanderait est factice.
case "${1:-}" in -u) echo 0 ;; *) echo "uid=0(root) gid=0(root) groupes=0(root)" ;; esac
EOF
mkfake apt-get <<'EOF'
#!/usr/bin/env bash
printf 'apt-get %s\n' "$*" >> "$FAKELOG/apt.log"
sleep "${FAKE_APT_S:-0}"
exit 0
EOF
mkfake apt-mark <<'EOF'
#!/usr/bin/env bash
printf 'apt-mark %s\n' "$*" >> "$FAKELOG/apt.log"
exit 0
EOF
mkfake systemctl <<'EOF'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "$FAKELOG/systemctl.log"
case "$*" in
  *RequiresMountsFor*) echo /srv/bench ;;
  *MainPID*) echo "$FAKE_CT_PID" ;;
  show*) printf '2026-12-05 10:00:00 UTC\n' ;;
esac
exit 0
EOF
mkfake systemd-run <<'EOF'
#!/usr/bin/env bash
printf 'systemd-run %s\n' "$*" >> "$FAKELOG/systemd-run.log"
exit 0
EOF
mkfake iptables <<'EOF'
#!/usr/bin/env bash
printf 'iptables %s\n' "$*" >> "$FAKELOG/iptables.log"
# `-C` doit échouer pour que la règle soit posée, `-S` doit la montrer.
case "${1:-}" in
  -C) exit 1 ;;
  -S) printf -- '-A DOCKER-USER -d 169.254.169.254/32 -j DROP\n'
      printf -- '-A DOCKER-USER -d 169.254.42.42/32 -j DROP\n' ;;
esac
exit 0
EOF
mkfake ip6tables <<'EOF'
#!/usr/bin/env bash
printf 'ip6tables %s\n' "$*" >> "$FAKELOG/iptables.log"
case "${1:-}" in
  -C) exit 1 ;;
  -S) printf -- '-A DOCKER-USER -d fd00:42::42/128 -j DROP\n' ;;
esac
exit 0
EOF
mkfake poweroff <<'EOF'
#!/usr/bin/env bash
printf 'poweroff %s\n' "$*" >> "$FAKELOG/poweroff.log"
exit 0
EOF
mkfake shutdown <<'EOF'
#!/usr/bin/env bash
printf 'shutdown %s\n' "$*" >> "$FAKELOG/poweroff.log"
exit 0
EOF
mkfake docker <<'EOF'
#!/usr/bin/env bash
# docker factice : `load` journalise, `image inspect` rend l'identité que le
# manifeste annonce (c'est la seule chose que bootstrap.sh compare), `info` et
# `version` répondent comme un magasin overlay2.
printf 'docker %s\n' "$*" >> "$FAKELOG/docker.log"
M=${FAKE_MANIFEST:-}
case "${1:-}" in
  load)
    for a in "$@"; do case "$a" in -i) ;; *) LAST=$a ;; esac; done
    printf 'loaded %s\n' "${LAST:-?}" >> "$FAKELOG/docker-loaded.log"
    echo "Loaded image: fake"
    ;;
  info) if [[ $* == *DockerRootDir* ]]; then echo /srv/bench/docker; else echo overlay2; fi ;;
  version) echo "27.0.0-fake" ;;
  image)
    # image inspect --format '{{.Id}}' <tag>   |   --format '{{json .RootFS.Layers}}' <tag>
    fmt=${4:-} tag=${5:-}
    case "$fmt" in
      *RootFS.Layers*) echo "[]" ;;
      *) jq -r --arg t "$tag" '(.images[]? | select(.tag == $t) | .archive.config_digest // .id) // "absente"' "$M" 2>/dev/null || echo absente ;;
    esac
    ;;
  *) : ;;
esac
exit 0
EOF

if [ -n "$SLOT" ]; then
  # This networkless fixture has no Block device or mount privilege.
  mkfake findmnt <<'EOF'
#!/usr/bin/env bash
id=12345678-1234-1234-1234-123456789abc
case "${!#}" in
  SOURCE) echo UUID=${id^^} ;;
  UUID) echo "$id" ;;
  OPTIONS) echo rw ;;
  MAJ:MIN)
    if [[ ${FAKE_ROOT_AFTER_ADMISSION:-} == 1 && -s /run/bench-slot-admitted && $* == *' -T /srv/bench/containerd/'* ]]; then
      echo 8:1
    elif [[ $* == *'/srv/bench'* ]]; then echo 8:2
    else echo 8:1; fi ;;
  /srv/bench) exit 0 ;;
  *) exit 1 ;;
esac
EOF
  mkfake df <<'EOF'
#!/usr/bin/env bash
if [[ $* == '-B1 --output=avail /srv/bench' ]]; then printf 'Available\n135000000000\n'; else exec /usr/bin/df "$@"; fi
EOF
  # Mêmes binaires factices, autre fixture : la suite est dans ce fichier.
  . "$B/bootstrap-slot.rehearsal.sh"
  exit "$RC"
fi

# ---- 2. fixture du bucket : sous-ensemble réel du bundle --------------------
# Le bundle de la station porte 700 Mo d'images ; la répétition n'en a pas
# besoin. On garde donc les fichiers réels (mêmes empreintes, donc
# manifest-verify fait son vrai travail) et une seule petite image, et on
# retire du manifeste les images non servies : aucune empreinte n'est
# recalculée à la main.
SERVED=$S3R/campaign-v1/inputs
KEEP_IMG=alpine_3.tar
FILES=$(jq -r --arg img "$KEEP_IMG" \
  '.files[] | select((.path | startswith("images/")) | not) | .path' "$BUNDLE_SRC/manifest.json")
FILES="$FILES images/$KEEP_IMG"
n=0
for f in $FILES; do
  src=$BUNDLE_SRC/inputs/$f
  [ -s "$src" ] || { fail "fichier du manifeste absent du bundle : inputs/$f"; continue; }
  mkdir -p "$SERVED/$(dirname "$f")"
  cp "$src" "$SERVED/$f"
  n=$((n + 1))
done
ok "fixture : $n fichiers réels servis depuis $BUNDLE_SRC"

# Le runner est remplacé par un talon : la répétition vérifie que bootstrap.sh
# l'atteint, pas ce que la campagne mesure.
cat > "$SERVED/scripts/run-a.sh" <<'STUB'
#!/usr/bin/env bash
# talon de run-a.sh : bootstrap.sh doit l'atteindre et le laisser écrire.
OUT=${BENCH_ROOT:-/srv/bench}/out
mkdir -p "$OUT/run"
printf 'talon run-a : ROLE=%s RUN_ID=%s\n' "${VM_ROLE:-?}" "${RUN_ID:-?}" > "$OUT/runner.log"
printf 'run\n' > "$OUT/phase"
exit 0
STUB
chmod 755 "$SERVED/scripts/run-a.sh"

# Identité d'archive de l'image conservée, telle que bundle.sh l'écrit
# (image-digests.mjs lit l'archive `docker save`).
IMG_TAR=$SERVED/images/$KEEP_IMG
IMG_TAG=$(jq -r --arg f "images/$KEEP_IMG" '.images[] | select(.file == $f) | .tag' "$BUNDLE_SRC/manifest.json" | head -1)
INFO=$(timeout 300 node "$B/image-digests.mjs" "$IMG_TAR" 2>"$LOGD/image-digests.err") \
  || { fail "image-digests.mjs en échec : $(head -2 "$LOGD/image-digests.err")"; INFO='{}'; }
IMG_SHA=$(sha256sum "$IMG_TAR" | cut -d' ' -f1)
IMG_BYTES=$(stat -c %s "$IMG_TAR")
jq --arg img "$KEEP_IMG" --argjson info "$INFO" --arg sha "$IMG_SHA" --argjson bytes "$IMG_BYTES" '
  .images = [ (.images[] | select(.file == ("images/" + $img))
              | .sha256 = $sha | .bytes = $bytes | .archive = $info) ]
  | .files = [ (.files[]
                | select((.path | startswith("images/")) as $isimg
                         | (($isimg | not) or (.path == ("images/" + $img))))) ]
' "$BUNDLE_SRC/manifest.json" > "$S3R/campaign-v1/manifest.json"

# L'empreinte du talon remplace celle du vrai runner dans le manifeste.
RUN_SHA=$(sha256sum "$SERVED/scripts/run-a.sh" | cut -d' ' -f1)
RUN_BYTES=$(stat -c %s "$SERVED/scripts/run-a.sh")
jq --arg s "$RUN_SHA" --argjson b "$RUN_BYTES" \
  '(.files[] | select(.path == "scripts/run-a.sh") | .sha256) = $s
   | (.files[] | select(.path == "scripts/run-a.sh") | .bytes) = $b' \
  "$S3R/campaign-v1/manifest.json" > "$W/manifest.tmp" && mv "$W/manifest.tmp" "$S3R/campaign-v1/manifest.json"

# Le corpus de 2,09 Go n'est pas servi à la répétition (VM_NEEDS_CORPUS_ZST=0) :
# on sert un corpus minuscule et on met à jour son empreinte, sinon
# manifest-verify compte l'entrée `corpus` comme « absente » et l'étape inputs
# échoue pour une raison qui n'a rien à voir avec bootstrap.sh.
mkdir -p "$S3R/campaign-v1/corpus"
printf '{"talon":"corpus"}\n' > "$S3R/campaign-v1/corpus/deces-28M.ndjson.zst"
CORPUS_SHA=$(sha256sum "$S3R/campaign-v1/corpus/deces-28M.ndjson.zst" | cut -d' ' -f1)
CORPUS_BYTES=$(stat -c %s "$S3R/campaign-v1/corpus/deces-28M.ndjson.zst")
jq --arg s "$CORPUS_SHA" --argjson b "$CORPUS_BYTES" \
  '.corpus.sha256 = $s | .corpus.bytes = $b' \
  "$S3R/campaign-v1/manifest.json" > "$W/manifest.tmp" && mv "$W/manifest.tmp" "$S3R/campaign-v1/manifest.json"
[ "$(jq -r '.images | length' "$S3R/campaign-v1/manifest.json")" = "1" ] \
  && ok "manifeste de répétition : 1 image ($IMG_TAG), $(jq -r '.files | length' "$S3R/campaign-v1/manifest.json") fichiers" \
  || fail "manifeste de répétition inattendu"

# Outillage réel : le vrai s5cmd, le vrai node et le vrai tsx font le travail.
cp "$BUNDLE_SRC/toolchain.tar.zst" "$S3R/campaign-v1/toolchain.tar.zst"
MANIFEST_SHA=$(sha256sum "$S3R/campaign-v1/manifest.json" | cut -d' ' -f1)
TOOLCHAIN_SHA=$(sha256sum "$S3R/campaign-v1/toolchain.tar.zst" | cut -d' ' -f1)

# Secret factice : mêmes noms que le vrai, valeurs inventées, jamais affichées.
( umask 077
  printf 'BENCH_S3_ACCESS_KEY=BENCHFAKEKEY\nBENCH_S3_SECRET_KEY=benchfakesecret\nBENCH_S3_BUCKET=campaign-bench\n' \
    > "$W/s3.env" )
chmod 600 "$W/s3.env"

# ---- 3. serveur S3 local ----------------------------------------------------
S3_PID=
if [ -n "$S3_URL" ]; then
  note "S3 fourni par l'appelant : $S3_URL (aucun serveur lancé ici)"
else
  node "$B/fake-s3.mjs" --root "$S3R" --port 0 --state "$LOGD/s3.log" > "$LOGD/fake-s3.out" 2>&1 &
  S3_PID=$!
  for _ in $(seq 1 100); do
    S3_URL=$(sed -n 's/^fake-s3 \([0-9][0-9]*\).*/\1/p' "$LOGD/fake-s3.out" 2>/dev/null | head -1)
    [ -n "$S3_URL" ] && break
    sleep 0.1
  done
  [ -n "$S3_URL" ] || { fail "fake-s3 ne démarre pas : $(head -3 "$LOGD/fake-s3.out")"; exit 1; }
  S3_URL="http://127.0.0.1:$S3_URL"
  note "fake-s3 : $S3_URL (root $S3R)"
fi

cleanup() {
  [ -n "$S3_PID" ] && kill "$S3_PID" 2>/dev/null
  [ "$KEEP" = "1" ] || true
}
trap cleanup EXIT

# ---- 4. bootstrap.sh pour de vrai ------------------------------------------
# stop.sh se donne un PATH fixe (`$IN/toolchain/bin` d'abord, comme une unité
# systemd qui n'hérite de rien) : les binaires factices doivent être LÀ avant
# CHAQUE démarrage. Posés pour le second seulement, ils laissaient un premier
# démarrage en échec appeler le vrai systemctl (incident du 22/12/2026).
boot() { # boot <root> [env supplémentaire...]
  local root=$1 b; shift
  mkdir -p "$root/in/toolchain/bin"
  for b in systemctl poweroff shutdown docker; do
    cp -f "$FAKEBIN/$b" "$root/in/toolchain/bin/$b" || { fail "factice $b non posé"; exit 1; }
  done
  env -i \
    PATH="$FAKEBIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    FAKELOG="$LOGD" FAKEBIN="$FAKEBIN" \
    HOME="$W/home" BENCH_ROOT="$root" VM_ROLE=a S3_ENV_FILE="$W/s3.env" \
    S3_ENDPOINT="$S3_URL" S3_PREFIX=campaign-v1 S3_REGION=fr-par \
    MANIFEST_SHA256="$MANIFEST_SHA" TOOLCHAIN_SHA256="$TOOLCHAIN_SHA" \
    VM_NEEDS_CORPUS_ZST=0 RUN_MAX_S=1800 FAKE_MANIFEST="$root/in/manifest.json" \
    "$@" timeout 2400 bash "$B/bootstrap.sh"
}

VM=$W/vm
if boot "$VM" > "$LOGD/boot.out" 2>&1; then
  ok "bootstrap.sh va au bout de ses 8 étapes (env -i, S3 local, outillage réel)"
else
  fail "bootstrap.sh en échec : $(tail -3 "$LOGD/boot.out" | tr '\n' ' ')"
fi

for step in layout timer packages s3env toolchain inputs images run; do
  [ -e "$VM/run/steps/$step.done" ] && ok "étape $step terminée (marque écrite)" || fail "étape $step sans marque"
done

[ -x "$VM/in/toolchain/bin/s5cmd" ] && ok "outillage : s5cmd dépaqueté depuis le bucket" || fail "s5cmd absent après l'étape toolchain"
[ -x "$VM/in/toolchain/node/bin/node" ] && ok "outillage : node dépaqueté" || fail "node absent"

if [ -s "$VM/out/manifest-check.txt" ]; then
  ok "manifest-verify a tourné : $(grep -c 'ok' "$VM/out/manifest-check.txt" 2>/dev/null || echo 0) lignes ok"
else
  fail "manifest-verify n'a rien écrit"
fi
[ "$(jq -r '.images[0].verdict // "absent"' "$VM/out/image-identity.json" 2>/dev/null)" != "absent" ] \
  && ok "identité d'image inscrite : $(jq -r '.images[0].verdict' "$VM/out/image-identity.json")" \
  || fail "image-identity.json absent ou sans verdict"

# bits d'exécution reposés après l'aller-retour S3 (W1-04)
[ -x "$VM/in/scripts/pack.sh" ] && ok "pack.sh exécutable après téléchargement (W1-04)" || fail "pack.sh non exécutable après l'étape inputs"
[ -x "$VM/in/surch/deploy/bench-local/fair-ab.sh" ] && ok "fair-ab.sh exécutable après téléchargement" || fail "fair-ab.sh non exécutable"

# le runner est atteint, en arrière-plan, et setsid l'a mis dans son groupe
[ -s "$VM/out/runner.log" ] && ok "runner atteint : $(cat "$VM/out/runner.log")" || fail "runner non atteint"
[ -s "$VM/run/runner.pid" ] && ok "pid du runner inscrit" || fail "runner.pid absent"

# battement BOOT poussé sur le bucket
if [ -s "$S3R/campaign-v1/results/a/BOOT.json" ]; then
  ok "BOOT.json poussé sous results/a/ ($(jq -r '.phase // "?"' "$S3R/campaign-v1/results/a/BOOT.json"))"
else
  fail "BOOT.json non poussé (l'étape inputs doit battre le cœur une fois)"
fi

# le curlrc qui porte les deux clés ne survit pas à l'étape inputs (W1-24)
[ -e "$VM/run/curlrc" ] && fail "curlrc toujours présent après l'étape inputs (W1-24)" || ok "curlrc supprimé après usage (W1-24)"

# journal du bootstrap emballé (W1-16) et aucun passage par /tmp (W1-21)
if [ -s "$VM/out/bootstrap.log" ]; then
  ok "journal du bootstrap écrit dans \$OUT (W1-16) : $(wc -l < "$VM/out/bootstrap.log") lignes"
  # Le journal ne doit pas désigner /tmp comme espace de travail. Sur une VM les
  # chemins sont /srv/bench ; ici la racine du banc est sous $BENCH_CACHE, dont
  # le chemin de la station contient lui-même `/tmp/` — on l'exclut.
  if grep -F '/tmp/' "$VM/out/bootstrap.log" | grep -vF "$BENCH_CACHE" | grep -q .; then
    fail "le journal mentionne /tmp : $(grep -F '/tmp/' "$VM/out/bootstrap.log" | grep -vF "$BENCH_CACHE" | head -1)"
  else
    ok "aucun chemin /tmp hors de la racine du banc (W1-21)"
  fi
else
  fail "aucun journal de bootstrap dans \$OUT (W1-16)"
fi

# bench.env : ce que stop.sh relira (W1-03)
if grep -qx 'VM_ROLE=a' "$VM/run/bench.env" 2>/dev/null && grep -q '^RUN_ID=' "$VM/run/bench.env"; then
  ok "bench.env porte VM_ROLE et RUN_ID"
else
  fail "bench.env incomplet : $(cat "$VM/run/bench.env" 2>/dev/null | tr '\n' ' ')"
fi

# le minuteur a été armé avec l'environnement et `bash` (W1-03/W1-04)
if grep -q -- '--on-active=1800' "$LOGD/systemd-run.log" 2>/dev/null \
   && grep -q -- "EnvironmentFile=$VM/run/bench.env" "$LOGD/systemd-run.log" \
   && grep -q -- 'bin/bash .*stop.sh' "$LOGD/systemd-run.log"; then
  ok "minuteur armé : systemd-run --on-active + EnvironmentFile + bash stop.sh (W1-03)"
else
  fail "systemd-run inattendu : $(cat "$LOGD/systemd-run.log" 2>/dev/null | tr '\n' ' ')"
fi

# docker load : le fichier du manifeste, pas le glob du répertoire (W1-11)
if grep -qx 'loaded .*/images/alpine_3.tar' "$LOGD/docker-loaded.log" 2>/dev/null \
   && [ "$(wc -l < "$LOGD/docker-loaded.log")" = "1" ]; then
  ok "docker load : une seule archive, celle que le manifeste nomme (W1-11)"
else
  fail "docker load inattendu : $(cat "$LOGD/docker-loaded.log" 2>/dev/null | tr '\n' ' ')"
fi

# métadonnées des conteneurs bloquées, IPv4 et IPv6 (W1-22)
if grep -q '169.254.42.42' "$LOGD/iptables.log" 2>/dev/null && grep -q 'fd00:42::42' "$LOGD/iptables.log"; then
  ok "métadonnées bloquées : 169.254.42.42 et fd00:42::42 (W1-22)"
else
  fail "règle métadonnées incomplète : $(cat "$LOGD/iptables.log" 2>/dev/null | tr '\n' ' ')"
fi

# ---- 5. état de bucket hérité : rien ne démarre (W1-06) ---------------------
mkdir -p "$S3R/campaign-v1/results/a"
printf '{"marker":"DONE"}\n' > "$S3R/campaign-v1/results/a/DONE.json"
VM2=$W/vm-stale
if boot "$VM2" > "$LOGD/boot-stale.out" 2>&1; then
  fail "un deuxième démarrage sur un préfixe déjà peuplé a été accepté (W1-06)"
else
  reason=$(cat "$VM2/run/stop-reason" 2>/dev/null || true)
  case "$reason" in
    *stale-bucket-state*) ok "état hérité refusé : $reason (W1-06)" ;;
    *) fail "refus pour une autre raison : '${reason}'" ;;
  esac
  # le refus passe par stop.sh : emballage de ce qui existe puis poussée sous
  # une clé valide (results/a/…), et extinction refusée : pas de VM louée ici
  if [ -s "$S3R/campaign-v1/results/a/PARTIAL.json" ]; then
    ok "refus emballé et poussé : results/a/PARTIAL.json (W1-03)"
    # `sync` avant la décision peut prendre une minute sur une station
    # chargée : on attend la ligne, on ne la suppose pas instantanée.
    for _ in $(seq 1 120); do
      grep -q 'shutdown-refused-no-vm-proof' "$VM2/out/bootstrap.log" 2>/dev/null && break
      sleep 1
    done
    grep -q 'shutdown-refused-no-vm-proof' "$VM2/out/bootstrap.log" 2>/dev/null \
      && ok "extinction refusée sans preuve de VM louée, après poussée" \
      || fail "poussée faite mais refus d'extinction absent du journal"
  else
    fail "stop.sh n'a rien poussé sous results/a/ : $(ls "$S3R/campaign-v1/results/a/" 2>/dev/null | tr '\n' ' ')"
  fi
  grep -q 'poweroff' "$LOGD/systemctl.log" 2>/dev/null && fail "extinction demandée sans preuve de VM louée"
  # Le journal de stop.sh doit être lisible : un `exec 9>>… 2>/dev/null`
  # redirigeait le stderr du SHELL, donc toute la couche 3 parlait dans le vide.
  if grep -q '^\[stop ' "$VM2/out/bootstrap.log" 2>/dev/null; then
    ok "journal de stop.sh lisible ($(grep -c '^\[stop ' "$VM2/out/bootstrap.log") lignes)"
  else
    fail "stop.sh n'a rien écrit dans le journal : sa sortie est redirigée vers /dev/null"
  fi
fi
rm -rf "$S3R/campaign-v1/results/a/DONE.json"

# ---- 6. verdict -------------------------------------------------------------
if [ -n "$S3_PID" ]; then kill "$S3_PID" 2>/dev/null; S3_PID=; fi
if [ "$RC" -eq 0 ]; then
  printf 'PASS bootstrap.rehearsal.sh (%s)\n' "$W"
else
  printf 'FAIL bootstrap.rehearsal.sh — voir %s\n' "$W"
fi
exit "$RC"
