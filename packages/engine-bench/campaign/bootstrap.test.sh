#!/usr/bin/env bash
# bootstrap.test.sh — recette de bootstrap.sh après la revue globale.
# Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B1) et revue
# R3 (identité des images), R4 (outillage hors user-data), R6 (secret S3 livré
# après le boot, métadonnées bloquées), R8 (budget par rôle), R11 (ordre des
# étapes, chemin d'échec).
#
#   ./bootstrap.test.sh
#
# Aucun root, aucun réseau, aucun bucket : les modes de recette du script
# (--dry-run, --emit-helpers, --check-s3env, --image-check) sont exercés, plus
# les propriétés que la revue exige et qui se lisent dans le texte du script.
# Rien n'est écrit dans /tmp : tout va dans $BENCH_CACHE/campaign-v1/.
set -uo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-bootstrap}
SCRIPT=$B/bootstrap.sh

RC=0
log() { printf '[bootstrap.test] %s\n' "$*"; }
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
skip() { printf 'skip   %s\n' "$*"; }

rm -rf "$W"
mkdir -p "$W"

# ---- 1. syntaxe et help ----------------------------------------------------
if bash -n "$SCRIPT" 2>"$W/syntax.txt"; then ok "bash -n bootstrap.sh"; else fail "bash -n : $(cat "$W/syntax.txt")"; fi
"$SCRIPT" --help > "$W/help.txt" 2>&1
grep -q '^set -euo pipefail' "$W/help.txt" && fail "--help imprime du code (plage sed trop large)" || ok "--help n'imprime que l'en-tête"
grep -q -- '--image-check' "$W/help.txt" && ok "--help documente les modes de recette" || fail "--help incomplet"

# ---- 2. ordre des étapes et budget par rôle (R8, R11) ----------------------
VM_ROLE=a "$SCRIPT" --dry-run > "$W/dry-a.txt" 2>&1 || fail "--dry-run (rôle a) en échec"
attendu=(layout timer packages s3env toolchain inputs images run)
precedent=0
ordre_ok=1
for etape in "${attendu[@]}"; do
  ligne=$(grep -n "\. $etape " "$W/dry-a.txt" | head -1 | cut -d: -f1)
  if [ -z "$ligne" ] || [ "$ligne" -le "$precedent" ]; then ordre_ok=0; fi
  precedent=${ligne:-0}
done
if [ "$ordre_ok" = "1" ]; then
  ok "ordre des étapes : ${attendu[*]}"
else
  fail "ordre des étapes inattendu : $(grep -E '^[0-9]+\. ' "$W/dry-a.txt" | tr '\n' ' ')"
fi
# Le minuteur doit être armé avant tout accès réseau (revue R11).
if [ "$(grep -n '\. timer ' "$W/dry-a.txt" | cut -d: -f1)" -lt "$(grep -n '\. packages ' "$W/dry-a.txt" | cut -d: -f1)" ]; then
  ok "minuteur armé avant apt (R11)"
else
  fail "le minuteur n'est pas armé avant les paquets"
fi
grep -q 'budget=25200s' "$W/dry-a.txt" && ok "budget VM A = 25200 s (T0+7:00)" || fail "budget VM A != 25200 s"
# Une seule borne anti-silence partout (ordre A2) : 300 s par défaut. La surcharge
# n'est lue que si un marqueur de conteneur existe.
if [ -e /.dockerenv ] || [ -e /run/.containerenv ]; then borne=20; else borne=300; fi
SENTINEL_STOP_S=20 VM_ROLE=a "$SCRIPT" --dry-run > "$W/dry-a20.txt" 2>&1
grep -q 'la sentinelle éteint à 300s .* toutes les 30s' "$W/dry-a.txt" && grep -q "la sentinelle éteint à ${borne}s " "$W/dry-a20.txt" \
  && ok "sentinelle : 300 s par défaut, surcharge demandée 20 s → $borne s ici" || fail "borne de la sentinelle : $(grep sentinelle "$W/dry-a.txt")"
VM_ROLE=b "$SCRIPT" --dry-run > "$W/dry-b.txt" 2>&1
grep -q 'budget=27000s' "$W/dry-b.txt" && ok "budget VM B = 27000 s (T0+7:30)" || fail "budget VM B != 27000 s"
if [ "$(grep -c '/tmp' "$W/dry-a.txt")" -eq 0 ]; then ok "aucun chemin sous /tmp (rôle a)"; else fail "/tmp apparaît dans le dry-run"; fi
grep -q 'set -x' "$SCRIPT" && fail "le script contient set -x" || ok "aucun set -x"

# ---- 3. propriétés lues dans le texte (R4, R6, R11) ------------------------
# R4 : l'outillage n'est plus livré dans le user-data, il est téléchargé par
# curl avec signature, clés dans un fichier mode 600.
grep -q 's3_get "\$TOOLCHAIN_KEY"' "$SCRIPT" && ok "outillage téléchargé depuis le bucket (R4)" \
  || fail "l'outillage n'est pas téléchargé par s3_get"
grep -q 'charge utile d.outillage absente' "$SCRIPT" && fail "reste un chemin « payload fourni par k8s »" \
  || ok "plus de charge utile fournie par k8s"
grep -q 'aws-sigv4 = "aws:amz:' "$SCRIPT" && ok "curl config porte aws-sigv4 (R4)" || fail "curlrc sans aws-sigv4"
grep -q 'umask 077' "$SCRIPT" && ok "fichier de configuration curl en umask 077" || fail "umask 077 absent"
if grep -qE 'curl[^\n]*-u ["$]' "$SCRIPT"; then fail "clés passées en argv (-u)"; else ok "clés jamais en argv"; fi
grep -q 'TOOLCHAIN_SHA256' "$SCRIPT" && grep -q 'MANIFEST_SHA256' "$SCRIPT" \
  && ok "empreintes du user-data vérifiées (R4)" || fail "empreintes du user-data absentes"
# R6 : attente du secret livré après le boot + blocage des métadonnées.
grep -q 'S3ENV_WAIT_S' "$SCRIPT" && ok "attente du secret S3 bornée (R6)" || fail "attente du secret absente"
grep -q 's3env-missing' "$SCRIPT" && ok "raison s3env-missing (arrêt par stop.sh)" || fail "raison s3env-missing absente"
grep -q 'DOCKER-USER' "$SCRIPT" && grep -q '169.254.169.254' "$SCRIPT" \
  && ok "métadonnées bloquées pour les conteneurs (R6)" || fail "règle DOCKER-USER absente"
# R11 : verrou dpkg, unités de mise à jour masquées, trap ERR vers stop.sh.
grep -q 'DPkg::Lock::Timeout=600' "$SCRIPT" && ok "apt avec DPkg::Lock::Timeout (R11)" || fail "DPkg::Lock::Timeout absent"
grep -q 'apt-daily-upgrade.timer' "$SCRIPT" && grep -q 'mask' "$SCRIPT" \
  && ok "mises à jour automatiques masquées (R11)" || fail "masquage des mises à jour absent"
grep -q "trap 'on_error \$LINENO' ERR" "$SCRIPT" && ok "trap ERR vers stop.sh (R11)" || fail "trap ERR absent"
grep -q 'stop-reason' "$SCRIPT" && ok "raison d'échec inscrite pour stop.sh" || fail "stop-reason absent"
# Auto-nettoyage d'une relance : état hérité archivé (jamais d'arrêt sec sur
# réussite, arrêt propre si l'archivage échoue), conteneurs résiduels
# supprimés par nom explicite seulement.
grep -q 'results-stale/$RUN_ID-prepass' "$SCRIPT" && grep -q 's5cmd.*sync\|sync \\' "$SCRIPT" \
  && ok "état hérité archivé sous results-stale/<RUN_ID>-prepass/ (s5cmd sync)" \
  || fail "archivage results-stale absent"
grep -q 'archive_stale_prefix' "$SCRIPT" && grep -q 'stale-bucket-state:' "$SCRIPT" \
  && ok "échec d'archivage → arrêt propre stale-bucket-state (fail-safe)" \
  || fail "repli après échec d'archivage absent"
# Correctif archivage 27/12 (relecture croisée) : lecteur strict commun
# préflight+vérification, comparaison clé+taille AVANT suppression, rejet
# explicite du slot m-build-w30, variable allow-stale retirée.
grep -q 's3_list_strict "$S3_PREFIX/$sub/"' "$SCRIPT" && grep -q 's3_list_strict "$dest_prefix/"' "$SCRIPT" \
  && ok "archivage : listages stricts source et destination comparés clé+taille avant suppression" \
  || fail "vérification clé+taille de la copie absente"
grep -q 'ALLOW_STALE''_BUCKET' "$SCRIPT" && fail "variable allow-stale encore présente dans bootstrap.sh" \
  || ok "variable allow-stale retirée (définitions et lectures)"
grep -q 'm-build-w30' "$SCRIPT" && ok "slot m-build-w30 : archivage explicitement refusé" \
  || fail "refus d'archivage du slot m-build-w30 absent"
if grep -q 'docker prune' "$SCRIPT"; then fail "docker prune présent (suppression globale interdite)"; else ok "aucun docker prune"; fi
grep -q 'bench-dataprep-' "$SCRIPT" && grep -q 'engine-bench-ext-' "$SCRIPT" && grep -q 'bench-surch-restored' "$SCRIPT" \
  && ok "conteneurs résiduels : noms des scripts existants réutilisés" \
  || fail "noms de conteneurs de campagne absents"

# ---- 3bis. bundle 17 : plugin docker compose installé et exigé -------------
# Le docker.io d'Ubuntu 24.04 ne porte pas `docker compose` ; run-b.sh l'exige
# au préflight. `step_packages` est EXTRAITE et exécutée avec apt, systemctl et
# docker factices : elle doit demander docker-compose-v2 et mourir (cause
# nommée) si `docker compose version` échoue après l'installation.
PK=$W/packages
mkdir -p "$PK/bin"
sed -n '/^cleanup_campaign_containers() {/,/^}/p; /^step_packages() {/,/^}/p' "$SCRIPT" > "$PK/step_packages.sh"
for f in apt-get apt-mark systemctl service; do
  printf '#!/usr/bin/env bash\nprintf "%%s %%s\\n" "%s" "$*" >> "%s/calls.log"\nexit 0\n' "$f" "$PK" > "$PK/bin/$f"
done
printf '#!/usr/bin/env bash\nexit 1\n' > "$PK/bin/fuser"
cat > "$PK/bin/docker" <<'DK'
#!/usr/bin/env bash
if [ "$1" = compose ]; then
  [ "${FAKE_COMPOSE:-0}" = 1 ] || { echo "docker: unknown command: docker compose" >&2; exit 1; }
  [ "${2:-}" = version ] && { [ "${3:-}" = --short ] && echo 2.40.3 || echo "Docker Compose version 2.40.3"; }
fi
exit 0
DK
chmod 755 "$PK"/bin/*
pk_run() {
  : > "$PK/calls.log"
  env PATH="$PK/bin:$PATH" FAKE_COMPOSE="$1" bash -c '
    set -Eeuo pipefail
    log() { printf "[log] %s\n" "$*"; }
    die() { printf "[die] %s\n" "$*"; exit 9; }
    . "$1"; step_packages' _ "$PK/step_packages.sh" > "$PK/out-$1.txt" 2>&1
}
pk_run 1; rc_pk=$?
[ "$rc_pk" -eq 0 ] && grep -q 'install .*docker.io docker-compose-v2 ' "$PK/calls.log" \
  && ok "step_packages : apt installe docker-compose-v2 avec docker.io (bundle 17)" \
  || fail "step_packages : docker-compose-v2 non demandé (sortie $rc_pk) : $(grep install "$PK/calls.log")"
grep -q 'docker compose : 2.40.3' "$PK/out-1.txt" && ok "step_packages : version de compose journalisée" || fail "version de compose non journalisée"
grep -q 'hold docker.io docker-compose-v2' "$PK/calls.log" && ok "docker-compose-v2 tenu (apt-mark hold)" || fail "docker-compose-v2 non tenu"
pk_run 0; rc_pk0=$?
[ "$rc_pk0" -eq 9 ] && grep -q 'plugin docker compose absent' "$PK/out-0.txt" \
  && ok "plugin compose absent après apt : arrêt à l'étape packages, cause nommée" \
  || fail "plugin compose absent non détecté (sortie $rc_pk0) : $(tail -2 "$PK/out-0.txt")"

# ---- 3ter. conteneurs résiduels : suppression scopée par nom explicite ----
# cleanup_campaign_containers est EXTRAITE et exécutée avec un docker factice :
# seuls les noms de campagne (fixes + préfixes bench-dataprep-/engine-bench-
# ext-) sont supprimés, un conteneur hors campagne ne l'est jamais.
if (
  set -Eeuo pipefail
  eval "$(awk '/^cleanup_campaign_containers\(\) \{/,/^\}/' "$SCRIPT")"
  CLOG=$W/containers.log; : > "$CLOG"
  log() { printf '[log] %s\n' "$*" >> "$CLOG"; }
  docker() {
    case "${1:-} ${2:-}" in
      "ps -a") printf '%s\n' bench-es bench-dataprep-surch-w30 engine-bench-ext-es-proxy poste-dev fairab-surch ;;
      "rm -f") printf 'rm %s\n' "${3:-}" >> "$CLOG" ;;
      *) return 0 ;;
    esac
  }
  cleanup_campaign_containers
  grep -qx 'rm bench-es' "$CLOG" && grep -qx 'rm bench-dataprep-surch-w30' "$CLOG" \
    && grep -qx 'rm engine-bench-ext-es-proxy' "$CLOG" && grep -qx 'rm fairab-surch' "$CLOG" \
    && ! grep -q 'poste-dev' "$CLOG"
  # Docker absent : passage sans erreur.
  docker() { return 1; }
  command -v docker >/dev/null 2>&1 || true
  cleanup_campaign_containers
) > "$W/containers.out" 2>&1; then
  ok "conteneurs résiduels : noms de campagne supprimés, hors-campagne intact, docker absent toléré"
else
  fail "nettoyage des conteneurs résiduels ($(cat "$W/containers.out"))"
fi

# ---- 4. stop.sh EXÉCUTÉ (R5, R10, W1-03, W1-09, W1-10) ---------------------
# La revue reprochait justement à cette recette de LIRE le texte de stop.sh au
# lieu de l'exécuter : un stop.sh qui refusait de pousser passait la recette.
# Les cas ci-dessous lancent le vrai stop.sh contre une VM factice (arbre
# $ROOT, bench.env, faux s5cmd/systemctl/poweroff, vrai pack.sh, bucket sur
# disque) et regardent ce qui arrive AU BUCKET et à l'extinction.
HELPERS=$W/helpers
"$SCRIPT" --emit-helpers="$HELPERS" > "$W/emit.txt" 2>&1
if [ -s "$HELPERS/stop.sh" ]; then ok "stop.sh écrit par --emit-helpers"; else fail "stop.sh absent"; fi
if bash -n "$HELPERS/stop.sh" 2>"$W/stop-syntax.txt"; then ok "bash -n stop.sh"; else fail "bash -n stop.sh : $(cat "$W/stop-syntax.txt")"; fi
[ -s "$HELPERS/curlrc.model" ] && ok "modèle de curlrc écrit" || fail "curlrc.model absent"

FAKEBIN=$W/fakebin
mkdir -p "$FAKEBIN"
cat > "$FAKEBIN/systemctl" <<'F'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "${FAKE_LOG:?}"
exit 0
F
cat > "$FAKEBIN/poweroff" <<'F'
#!/usr/bin/env bash
printf 'poweroff %s\n' "$*" >> "${FAKE_LOG:?}"
exit 0
F
# s5cmd : `--endpoint-url URL cp SRC s3://bucket/cle`. FAKE_S5_DIE=1 simule une
# poussée impossible (bucket absent, réseau coupé).
cat > "$FAKEBIN/s5cmd" <<'F'
#!/usr/bin/env bash
printf 's5cmd %s\n' "$*" >> "${FAKE_LOG:?}"
if [ "${FAKE_S5_DIE:-0}" = "1" ]; then printf 's5cmd: panne simulée\n' >&2; exit 1; fi
src= key=
while [ $# -gt 0 ]; do
  case "$1" in
    --endpoint-url) shift 2 ;;
    cp) src=$2; key=$3; shift 3 ;;
    *) shift ;;
  esac
done
[ -n "$src" ] && [ -n "$key" ] || { printf 's5cmd factice : arguments inattendus\n' >&2; exit 2; }
rel=${key#s3://}
dest="${FAKE_BUCKET_ROOT:?}/$rel"
mkdir -p "$(dirname "$dest")" && cp "$src" "$dest"
F
chmod 755 "$FAKEBIN"/*

# mkvm <dir> <role> [lente] : VM factice. `lente` remplace pack.sh par une
# version qui dort, pour tenir le verrou de stop.sh (cas de concurrence).
mkvm() {
  local dir=$1 role=$2 variante=${3:-}
  rm -rf "$dir"
  mkdir -p "$dir/in/scripts" "$dir/in/toolchain/bin" "$dir/out/run" "$dir/run"
  cp "$B/pack.sh" "$dir/in/scripts/pack.sh"
  if [ "$variante" = "lente" ]; then
    cat > "$dir/in/scripts/pack.sh" <<'P'
#!/usr/bin/env bash
printf 'pack lente (verrou tenu)\n' >&2
sleep "${SLOW_PACK_S:-3}"
exit 1
P
  fi
  cp "$FAKEBIN/s5cmd" "$FAKEBIN/systemctl" "$FAKEBIN/poweroff" "$dir/in/toolchain/bin/"
  printf '{"ndjson":{"legs":1}}\n' > "$dir/out/run/ndjson"
  printf 'BENCH_S3_BUCKET=bucket-de-test\nBENCH_S3_ACCESS_KEY=AKIAEXAMPLE123456789\nBENCH_S3_SECRET_KEY=fausse/valeur/de/test\n' > "$dir/s3.env"
  cat > "$dir/run/bench.env" <<EOF
BENCH_ROOT=$dir
BENCH_IN=$dir/in
BENCH_OUT=$dir/out
BENCH_RUN=$dir/run
VM_ROLE=$role
HOME=$dir
TMPDIR=$dir/run
S3_ENDPOINT=http://127.0.0.1:9
S3_REGION=fr-par
S3_PREFIX=campaign-v1
S3_ENV_FILE=$dir/s3.env
RUN_MAX_S=60
RUN_ID=recette
EOF
}

# --- 4.0 les vrais systemctl/poweroff sont hors d'atteinte -----------------
# Exercer host-guard.sh en ne redirigeant que ses chemins de lecture. Le
# répertoire systemd existe, les marqueurs de conteneur sont absents.
HG=$W/host-guard
mkdir -p "$HG/run/systemd/system" "$HG/run/cloud-init"
sed -E 's# (/run/(systemd/system|systemd/container|\.containerenv|cloud-init/cloud-id)|/\.dockerenv)([ ;])# "$guard_root\1"\3#g' \
  "$B/host-guard.sh" > "$HG/guard.sh"
for cas in scaleway scaleway-sans-lf openstack openstack-sans-lf absent none espace multiligne double-lf nul; do
  attendu=2
  case "$cas" in
    scaleway|openstack) printf '%s\n' "$cas" > "$HG/run/cloud-init/cloud-id"; attendu=0 ;;
    scaleway-sans-lf|openstack-sans-lf) printf '%s' "${cas%-sans-lf}" > "$HG/run/cloud-init/cloud-id"; attendu=0 ;;
    absent) rm -f "$HG/run/cloud-init/cloud-id" ;;
    none) printf 'none\n' > "$HG/run/cloud-init/cloud-id" ;;
    espace) printf 'openstack \n' > "$HG/run/cloud-init/cloud-id" ;;
    multiligne) printf 'scaleway\nnone\n' > "$HG/run/cloud-init/cloud-id" ;;
    double-lf) printf 'openstack\n\n' > "$HG/run/cloud-init/cloud-id" ;;
    nul) printf 'openstack\0' > "$HG/run/cloud-init/cloud-id" ;;
  esac
  rc=0
  guard_root="$HG" CLOUD_ID=scaleway bash -euo pipefail -c '. "$1"; printf "démarrage autorisé\n"' _ "$HG/guard.sh" \
    > "$HG/$cas.out" 2>&1 || rc=$?
  if [ "$attendu" -eq 0 ]; then motif='^démarrage autorisé$'; else motif='^REFUS host-system-bus :'; fi
  if [ "$rc" -eq "$attendu" ] && grep -q "$motif" "$HG/$cas.out"; then
    ok "host-guard ($cas) : sortie $rc"
  else
    fail "host-guard ($cas) : sortie $rc ($attendu attendu), $(cat "$HG/$cas.out")"
  fi
done

# Incident du 22/12/2026 : le PATH de stop.sh menait au vrai systemctl du poste.
# Les lignes PATH sont EXTRAITES de stop.sh et résolues comme il le fait, pour
# un rôle avec outillage factice, le même rôle sans lui (échec avant l'étape
# toolchain, le cas de l'incident) et un rôle h/i/j. Hors de $W, seul « absent »
# est admis. En échec, la recette s'arrête AVANT de lancer stop.sh.
sed -n '/^export PATH=/p; /toolchain\/bin:\$PATH/p' "$HELPERS/stop.sh" > "$W/stop-path.sh"
[ "$(wc -l < "$W/stop-path.sh")" -eq 2 ] || { fail "lignes PATH de stop.sh non reconnues : $(cat "$W/stop-path.sh")"; exit 1; }
mkvm "$W/vm-path" a
reachable=0
for cas in "a:$W/vm-path/in" "a:$W/sans-outillage" "j:$W/vm-path/in"; do
  for cmd in systemctl poweroff; do
    vu=$(ROLE=${cas%%:*} IN=${cas#*:} bash -c '. "$1"; command -v "$2" || true' _ "$W/stop-path.sh" "$cmd")
    case "$vu" in
      ''|"$W"/*) ok "PATH de stop.sh ($cas) : $cmd = ${vu:-absent}" ;;
      *) fail "PATH de stop.sh ($cas) : $cmd système atteignable ($vu)"; reachable=1 ;;
    esac
  done
done
[ "$reachable" = 0 ] || { printf 'FAIL bootstrap.test.sh — binaires système atteignables, stop.sh non lancé\n'; exit 1; }

# stop-vm.sh : le même stop.sh, dont le chemin de preuve (en dur) est réécrit
# vers un cloud-id de recette, pour maîtriser les cas d'acceptation et de refus.
sed "s#< /run/cloud-init/cloud-id#< $W/cloud-id#" "$HELPERS/stop.sh" > "$HELPERS/stop-vm.sh"
grep -qF "< $W/cloud-id" "$HELPERS/stop-vm.sh" || { fail "chemin de preuve introuvable dans stop.sh"; exit 1; }
printf 'scaleway\n' > "$W/cloud-id"

# --- 4a. rôle valide sur VM louée : trois objets poussés, puis extinction ---
V=$W/vm-a
mkvm "$V" a
printf 'recette : raison de la couche 3\n' > "$V/run/stop-reason"
export FAKE_LOG=$V/fake.log
export FAKE_BUCKET_ROOT=$V/bucket
: > "$FAKE_LOG"
BENCH_ROOT=$V PUSH_BACKOFF_S=0 timeout 180 bash "$HELPERS/stop-vm.sh" > "$W/stop-a.out" 2>&1
rc=$?
if [ "$rc" -eq 0 ]; then ok "stop.sh (rôle a) sort en 0"; else fail "stop.sh (rôle a) sort en $rc : $(tail -3 "$W/stop-a.out")"; fi
D=$V/bucket/bucket-de-test/campaign-v1/results/a
tarball=$(find "$D" -maxdepth 1 -name '*.tar.zst' -type f 2>/dev/null | head -1)
if [ -n "$tarball" ] && [ -s "$tarball" ]; then ok "stop.sh pousse l'archive sous results/a/ ($(basename "$tarball"))"; else fail "aucune archive poussée sous results/a/"; fi
if [ -n "$tarball" ] && [ -s "$tarball.sha256" ]; then ok "stop.sh pousse l'empreinte .sha256"; else fail ".sha256 absent du bucket"; fi
if [ -s "$D/PARTIAL.json" ]; then
  m=$(jq -r '.marker' "$D/PARTIAL.json" 2>/dev/null)
  r=$(jq -r '.reason' "$D/PARTIAL.json" 2>/dev/null)
  [ "$m" = "PARTIAL" ] && ok "marqueur PARTIAL poussé (marker=$m)" || fail "marqueur poussé avec marker='$m'"
  case "$r" in
    *"couche 3"*) ok "la raison de stop.sh arrive dans PARTIAL.json" ;;
    *) fail "raison du PARTIAL : '$r'" ;;
  esac
else
  fail "PARTIAL.json absent du bucket"
fi
[ -e "$V/out/run/stop" ] && ok "marqueur d'arrêt écrit pour sampler.sh (couche 1)" || fail "marqueur \$OUT/run/stop absent"
grep -qx 'systemctl poweroff' "$FAKE_LOG" && ok "scaleway : extinction demandée après poussée (W1-09)" || fail "scaleway : aucune extinction après poussée réussie"
# Le bug corrigé : un `exec 9>>… 2>/dev/null` muet envoyait TOUT le journal de
# stop.sh (poussée, refus, décision d'extinction) à /dev/null.
if grep -q '^\[stop ' "$W/stop-a.out" && grep -q 'extinction' "$W/stop-a.out"; then
  ok "le journal de stop.sh reste lisible sur stderr"
else
  fail "journal de stop.sh muet : $(head -3 "$W/stop-a.out")"
fi

# --- 4b. rôle invalide : rien n'est poussé, pas d'extinction ---------------
V=$W/vm-rien
mkvm "$V" ""
export FAKE_LOG=$V/fake.log
export FAKE_BUCKET_ROOT=$V/bucket
: > "$FAKE_LOG"
BENCH_ROOT=$V timeout 120 bash "$HELPERS/stop-vm.sh" > "$W/stop-norole.out" 2>&1
rc=$?
if [ "$rc" -eq 4 ]; then ok "stop.sh sans rôle sort en 4 (rien n'est poussé)"; else fail "stop.sh sans rôle sort en $rc (4 attendu)"; fi
[ -s "$V/out/pack/STOP-no-role.txt" ] && ok "trace STOP-no-role.txt écrite" || fail "STOP-no-role.txt absent"
if [ -z "$(find "$V/bucket" -type f 2>/dev/null | head -1)" ]; then ok "aucun objet poussé sous une clé sans rôle (W1-03)"; else fail "des objets ont été poussés sans rôle"; fi
grep -q 'poweroff' "$FAKE_LOG" && fail "extinction demandée alors que rien n'a été poussé" || ok "pas d'extinction sans rôle (les preuves restent lisibles)"
grep -q 'pack.sh' "$FAKE_LOG" && fail "pack.sh appelé sans rôle valide" || true

# --- 4c. poussée impossible : pas d'extinction (W1-09) ---------------------
V=$W/vm-ko
mkvm "$V" a
export FAKE_LOG=$V/fake.log
export FAKE_BUCKET_ROOT=$V/bucket
: > "$FAKE_LOG"
BENCH_ROOT=$V FAKE_S5_DIE=1 PUSH_BACKOFF_S=0 timeout 180 bash "$HELPERS/stop-vm.sh" > "$W/stop-ko.out" 2>&1
rc=$?
[ "$rc" -eq 0 ] && ok "stop.sh survit à une poussée impossible" || fail "stop.sh sort en $rc quand la poussée échoue"
grep -q 'poweroff' "$FAKE_LOG" && fail "VM éteinte après une poussée ratée : preuves perdues" || ok "pas d'extinction quand rien n'est poussé (W1-09)"
grep -q 'PAS d.extinction' "$W/stop-ko.out" && ok "stop.sh dit explicitement qu'il n'éteint pas" || fail "décision d'extinction non journalisée"

# --- 4d. deux stop.sh concurrents : un seul agit (W1-10) -------------------
V=$W/vm-lock
mkvm "$V" a lente
export FAKE_LOG=$V/fake.log
export FAKE_BUCKET_ROOT=$V/bucket
: > "$FAKE_LOG"
BENCH_ROOT=$V SLOW_PACK_S=4 timeout 120 bash "$HELPERS/stop.sh" > "$W/stop-lock-1.out" 2>&1 &
pid1=$!
# On attend que le premier tienne le verrou (il l'a pris avant d'appeler pack.sh).
for _ in $(seq 1 40); do grep -q 'pack lente' "$W/stop-lock-1.out" && break; sleep 0.25; done
BENCH_ROOT=$V timeout 120 bash "$HELPERS/stop.sh" > "$W/stop-lock-2.out" 2>&1
rc2=$?
wait "$pid1" || true
if [ "$rc2" -eq 0 ]; then ok "second stop.sh sort en 0 sans rien faire"; else fail "second stop.sh sort en $rc2"; fi
grep -q 'un autre stop.sh .*tient' "$W/stop-lock-2.out" && ok "le second stop.sh voit le verrou (W1-10)" || fail "verrou non détecté par le second stop.sh"
n=$(grep -c 'pack lente' "$W/stop-lock-1.out" "$W/stop-lock-2.out" 2>/dev/null | awk -F: '{s+=$2} END {print s+0}')
[ "$n" -eq 1 ] && ok "pack.sh n'a été lancé qu'une fois sur deux arrêts" || fail "pack.sh lancé $n fois"

# --- 4e. review-fix3 F4 : le runner a déjà poussé → stop.sh n'emballe pas ---
# Le runner écrit `$RUN/pushed` sous le verrou après une poussée réussie : un
# stop.sh tardif (couche 3) ne doit pas écraser DONE par un second PARTIAL.
V=$W/vm-pushed
mkvm "$V" a
printf 'openstack\n' > "$W/cloud-id"
printf 'DONE 2026-12-07T10:00:00Z\n' > "$V/run/pushed"
export FAKE_LOG=$V/fake.log
export FAKE_BUCKET_ROOT=$V/bucket
: > "$FAKE_LOG"
BENCH_ROOT=$V PUSH_BACKOFF_S=0 timeout 120 bash "$HELPERS/stop-vm.sh" > "$W/stop-pushed.out" 2>&1
rc=$?
[ "$rc" -eq 0 ] && ok "stop.sh après poussée du runner sort en 0" || fail "stop.sh (pushed) sort en $rc"
[ -z "$(find "$V/bucket" -type f 2>/dev/null | head -1)" ] && ok "aucun second emballage ni PARTIAL poussé (F4)" \
  || fail "stop.sh a poussé malgré la sentinelle : $(find "$V/bucket" -type f | head -3)"
grep -q 'pack.sh' "$FAKE_LOG" && fail "pack.sh appelé malgré la sentinelle" || true
grep -qx 'systemctl poweroff' "$FAKE_LOG" && ok "openstack : extinction demandée (les preuves sont déjà poussées)" || fail "openstack : pas d'extinction après sentinelle"
grep -q 'déjà poussé' "$W/stop-pushed.out" && ok "décision journalisée (runner déjà poussé)" || fail "décision non journalisée"

# --- 4f. sans preuve de VM louée : tout est poussé, l'extinction est refusée -
# Le fichier est absent, inconnu ou mal formé. Avec pushed, il manque après
# la poussée du runner.
for cas in absent none espace multiligne nul pushed; do
  V=$W/vm-noproof-$cas
  mkvm "$V" a
  export FAKE_LOG=$V/fake.log
  export FAKE_BUCKET_ROOT=$V/bucket
  : > "$FAKE_LOG"
  case "$cas" in
    absent|pushed) rm -f "$W/cloud-id" ;;
    none) printf 'none\n' > "$W/cloud-id" ;;
    espace) printf 'openstack \n' > "$W/cloud-id" ;;
    multiligne) printf 'openstack\nnone\n' > "$W/cloud-id" ;;
    nul) printf 'openstack\0' > "$W/cloud-id" ;;
  esac
  if [ "$cas" = pushed ]; then printf 'DONE 2026-12-22T00:00:00Z\n' > "$V/run/pushed"; fi
  CLOUD_ID=scaleway cloud=scaleway BENCH_ROOT=$V PUSH_BACKOFF_S=0 timeout 180 bash "$HELPERS/stop-vm.sh" > "$W/stop-noproof-$cas.out" 2>&1
  rc=$?
  [ "$rc" -eq 0 ] && grep -q 'shutdown-refused-no-vm-proof.*cloud-id acceptés : scaleway, openstack' "$W/stop-noproof-$cas.out" \
    && ok "sans preuve ($cas) : refus journalisé, sortie 0" || fail "sans preuve ($cas) : sortie $rc, $(tail -2 "$W/stop-noproof-$cas.out")"
  grep -q 'poweroff' "$FAKE_LOG" && fail "sans preuve ($cas) : extinction demandée" || ok "sans preuve ($cas) : aucune extinction"
  if [ "$cas" != pushed ]; then
    [ -s "$V/bucket/bucket-de-test/campaign-v1/results/a/PARTIAL.json" ] \
      && ok "sans preuve ($cas) : preuves emballées et poussées" || fail "sans preuve ($cas) : PARTIAL.json absent du bucket"
  fi
done

# --- 4g. un seul chemin d'extinction, le même partout ----------------------
# declare -f reformate la fonction émise. Comparer les trois déclarations
# sérialisées de la même façon sans appeler la fonction.
fn() {
  sed -n '/^guarded_poweroff *()/,/^}/p' "$1" |
    bash -c '. /dev/stdin; declare -f guarded_poweroff'
}
fn "$HELPERS/stop.sh" > "$W/fn-stop.txt"
[ -s "$W/fn-stop.txt" ] && fn "$B/run-a.sh" | cmp -s - "$W/fn-stop.txt" && fn "$B/run-b.sh" | cmp -s - "$W/fn-stop.txt" \
  && ok "guarded_poweroff identique dans stop.sh, run-a.sh et run-b.sh" || fail "guarded_poweroff diverge entre stop.sh, run-a.sh et run-b.sh"
hors=$(for f in "$B"/*.sh; do
  case "$f" in *.test.sh|*.rehearsal.sh) continue ;; esac
  sed '/^guarded_poweroff() {/,/^}/d; /^[[:space:]]*#/d' "$f" \
    | grep -E 'systemctl +(-[^ ]+ +)*(poweroff|halt|reboot|kexec|isolate)|(^|[;&|({]|then|do|else|sudo|exec)[[:space:]]*(/[a-z/]*/)?(poweroff|halt|reboot|shutdown|init +[06])([[:space:]]|$)|sysrq-trigger' \
    | sed "s#^#${f##*/}: #"
done)
[ -z "$hors" ] && ok "aucune extinction hors de guarded_poweroff" || fail "extinction non gardée : $hors"

# ---- 5. attente du secret S3 (R6) -----------------------------------------
S3ENV_WAIT_S=0 S3ENV_POLL_S=0 BENCH_ROOT=$W/root S3_ENV_FILE=$W/absent.env \
  "$SCRIPT" --check-s3env > "$W/s3env-absent.txt" 2>&1
rc=$?
if [ "$rc" -eq 3 ]; then ok "--check-s3env sort en 3 sans secret (pas d'extinction)"; else fail "--check-s3env sort en $rc (3 attendu)"; fi
grep -q 's3env-missing' "$W/s3env-absent.txt" && ok "raison s3env-missing produite" || fail "raison absente"
printf 'BENCH_S3_BUCKET=bucket-de-test\n' > "$W/present.env"
S3ENV_WAIT_S=0 S3ENV_POLL_S=0 BENCH_ROOT=$W/root S3_ENV_FILE=$W/present.env \
  "$SCRIPT" --check-s3env > "$W/s3env-present.txt" 2>&1
if [ $? -eq 0 ] && grep -q 's3env ok' "$W/s3env-present.txt"; then ok "secret présent : attente satisfaite"; else fail "secret présent non détecté"; fi

# ---- 6. identité des images sur la VM (R3) --------------------------------
IMAGE=
for candidat in alpine:3 node:22-alpine redis:7.2-alpine postgres:17-alpine; do
  docker image inspect --format '{{.Id}}' "$candidat" >/dev/null 2>&1 && { IMAGE=$candidat; break; }
done
if [ -z "$IMAGE" ]; then
  skip "aucune image locale : --image-check non exercé"
elif ! command -v docker >/dev/null 2>&1; then
  skip "docker absent : --image-check non exercé"
else
  ROOT=$W/root-image
  mkdir -p "$ROOT/in" "$ROOT/out" "$ROOT/run"
  # Le nom de l'image contient `:` et `/` : on ne nettoie QUE le nom, jamais le
  # chemin — sinon l'archive (60 Mo) atterrit dans le répertoire courant, c'est-à-dire
  # dans le dépôt.
  TAR=$W/$(printf '%s' "$IMAGE" | tr ':/' '__').tar
  timeout 600 docker save --platform linux/amd64 -o "$TAR" "$IMAGE" || fail "docker save $IMAGE"
  # `image-digests.mjs` sort en 1 quand un champ manque : sur un `docker save`
  # au format OCI il n'y a pas de digest de manifeste, seulement configuration
  # et diff_ids (c'est le cas d'un magasin containerd, comme ici). La recette
  # accepte ce cas, mais pas un relevé vide.
  INFO=$(node "$B/image-digests.mjs" "$TAR" 2>"$W/digests.err") || true
  if [ -n "$(printf '%s' "$INFO" | jq -r '.config_digest // empty' 2>/dev/null)" ] \
     && [ -n "$(printf '%s' "$INFO" | jq -r '.diff_ids | length' 2>/dev/null)" ]; then
    ok "relevé de digests de l'archive (layout=$(printf '%s' "$INFO" | jq -r '.layout'), manifeste=$(printf '%s' "$INFO" | jq -r 'if .manifest_digest == null then "absent" else "présent" end'))"
  else
    fail "image-digests.mjs en échec : $(cat "$W/digests.err")"
    INFO='{"layout":"inconnu","platform":{"os":"linux","architecture":"amd64"},"manifest_digest":null,"config_digest":null,"diff_ids":[]}'
  fi
  TAB=$(printf '\t')
  jq -n --arg ref "$IMAGE" --arg tag "$IMAGE" --argjson info "$INFO" \
    --arg id "$(docker image inspect --format '{{.Id}}' "$IMAGE")" \
    --arg sha "$(sha256sum "$TAR" | cut -d' ' -f1)" --argjson bytes "$(stat -c %s "$TAR")" \
    '{files:[], images:[{ref:$ref, tag:$tag, id:$id, roles:["a"], file:"images/x.tar",
      bytes:$bytes, sha256:$sha,
      archive:{layout:$info.layout, platform:$info.platform,
               config_digest:$info.config_digest, manifest_digest:$info.manifest_digest,
               diff_ids:$info.diff_ids}}]}' > "$ROOT/in/manifest.json"
  VM_ROLE=a BENCH_ROOT=$ROOT "$SCRIPT" --image-check > "$W/image-check.txt" 2>&1
  if [ $? -eq 0 ]; then ok "--image-check accepte l'image réelle ($IMAGE)"; else fail "--image-check refuse l'image : $(tail -2 "$W/image-check.txt")"; fi
  verdict=$(jq -r '.images[0].verdict' "$ROOT/out/image-identity.json" 2>/dev/null)
  [ -n "$verdict" ] && [ "$verdict" != "ECART" ] && ok "verdict inscrit : $verdict" || fail "verdict d'image : '$verdict'"
  jq -e '.docker.store and .docker.version' "$ROOT/out/image-identity.json" >/dev/null 2>&1 \
    && ok "magasin et version docker inscrits dans image-identity.json" \
    || fail "magasin docker non inscrit"
  # Une archive dont les diff_ids ne sont pas ceux de l'image doit être refusée.
  jq --arg faux "sha256:$(printf 'f%.0s' $(seq 1 64))" \
    '.images[0].archive.diff_ids=[$faux] | .images[0].archive.config_digest="sha256:nope" |
     .images[0].archive.manifest_digest="sha256:nope"' "$ROOT/in/manifest.json" > "$W/manifest-faux.json"
  cp "$W/manifest-faux.json" "$ROOT/in/manifest.json"
  VM_ROLE=a BENCH_ROOT=$ROOT "$SCRIPT" --image-check > "$W/image-check-faux.txt" 2>&1
  if [ $? -ne 0 ]; then ok "une identité d'archive fausse est refusée (R3)"; else fail "identité fausse acceptée"; fi
  jq -r '.images[0].verdict' "$ROOT/out/image-identity.json" 2>/dev/null | grep -q 'ECART' \
    && ok "verdict ECART inscrit après corruption" || fail "verdict ECART absent"
fi

# ---- run C : préfixe neuf, objets repris sous la base (bundle 18) ---------
VM_ROLE=c S3_PREFIX=campaign-v1-c S3_BASE_PREFIX=campaign-v1 TOOLCHAIN_KEY=campaign-v1/toolchain.tar.zst \
  CORPUS_KEY=campaign-v1/corpus/deces-28M.ndjson.zst "$SCRIPT" --dry-run > "$W/dry-c.txt" 2>&1
grep -q 'budget=18900s' "$W/dry-c.txt" && grep -q 'rollout=campaign-v1-c' "$W/dry-c.txt" \
  && grep -q 'objets : outillage campaign-v1/toolchain.tar.zst, corpus campaign-v1/corpus/deces-28M.ndjson.zst, entrées campaign-v1/inputs puis campaign-v1-c/inputs par-dessus' "$W/dry-c.txt" \
  && ok "VM C : budget 18900 s, préfixe campaign-v1-c, base campaign-v1 puis delta par-dessus" || fail "dry-run C : $(tail -2 "$W/dry-c.txt")"
VM_ROLE=d S3_PREFIX=campaign-v1-d S3_BASE_PREFIX=campaign-v1 TOOLCHAIN_KEY=campaign-v1/toolchain.tar.zst \
  CORPUS_KEY=campaign-v1/corpus/deces-28M.ndjson.zst "$SCRIPT" --dry-run > "$W/dry-d.txt" 2>&1
grep -q 'budget=18900s' "$W/dry-d.txt" && grep -q 'rollout=campaign-v1-d' "$W/dry-d.txt" \
  && grep -q 'entrées campaign-v1/inputs puis campaign-v1-d/inputs par-dessus' "$W/dry-d.txt" \
  && ok "VM D : budget 18900 s, préfixe campaign-v1-d, base campaign-v1 puis delta par-dessus" || fail "dry-run D : $(tail -2 "$W/dry-d.txt")"
VM_ROLE=e S3_PREFIX=campaign-v1-e S3_BASE_PREFIX=campaign-v1 TOOLCHAIN_KEY=campaign-v1/toolchain.tar.zst \
  CORPUS_KEY=campaign-v1/corpus/deces-28M.ndjson.zst "$SCRIPT" --dry-run > "$W/dry-e.txt" 2>&1
grep -q 'budget=28800s' "$W/dry-e.txt" && grep -q 'rollout=campaign-v1-e' "$W/dry-e.txt" \
  && ok "VM E : budget 28800 s (8 h), préfixe campaign-v1-e, base campaign-v1 puis delta" || fail "dry-run E : $(tail -2 "$W/dry-e.txt")"
VM_ROLE=a "$SCRIPT" --dry-run > "$W/dry-a2.txt" 2>&1
grep -q 'entrées campaign-v1/inputs$' "$W/dry-a2.txt" && grep -q 'corpus campaign-v1/corpus/deces-28M.ndjson.zst' "$W/dry-a2.txt" \
  && ok "sans S3_BASE_PREFIX : un seul préfixe (VM A et B inchangées)" || fail "dry-run A : $(tail -1 "$W/dry-a2.txt")"
l_base=$(grep -n 'cp "s3://$BENCH_S3_BUCKET/$S3_BASE_PREFIX/inputs/\*"' "$SCRIPT" | cut -d: -f1 | head -1)
l_pref=$(grep -n 'cp "s3://$BENCH_S3_BUCKET/$S3_PREFIX/inputs/\*"' "$SCRIPT" | cut -d: -f1 | head -1)
[ -n "$l_base" ] && [ -n "$l_pref" ] && [ "$l_base" -lt "$l_pref" ] \
  && ok "entrées : la base d'abord, le préfixe de la VM par-dessus (le fichier changé gagne)" || fail "ordre base/delta : base=$l_base préfixe=$l_pref"
grep -q 'cp "s3://$BENCH_S3_BUCKET/$CORPUS_KEY"' "$SCRIPT" && ok "corpus lu à CORPUS_KEY (couche décidée par bundle.sh)" || fail "corpus : CORPUS_KEY non utilisé"
sed -n '/^step_run() {/,/^}/p' "$SCRIPT" > "$W/step_run.txt"
l_exp=$(grep -n 'export BENCH_ROOT=$ROOT BENCH_IN=$IN BENCH_OUT=$OUT BENCH_RUN=$RUN' "$W/step_run.txt" | cut -d: -f1 | head -1)
l_set=$(grep -n 'setsid bash "$runner"' "$W/step_run.txt" | cut -d: -f1 | head -1)
[ -n "$l_exp" ] && [ -n "$l_set" ] && [ "$l_exp" -lt "$l_set" ] \
  && ok "runner lancé avec BENCH_ROOT/IN/OUT/RUN exportés (sinon /srv/bench hors racine par défaut)" || fail "step_run : chemins non exportés avant setsid"
grep -q 'S3_PREFIX/results/\$sub/\$marker.json' "$SCRIPT" && grep -q 's3_list_strict "$S3_PREFIX/$sub/"' "$SCRIPT" \
  && ok "battement et état hérité lus sous S3_PREFIX (jamais sous la base)" || fail "résultats hors S3_PREFIX"

# ---- Run M Fleet tests (lot 4: VM_SLOT, skip corpus, VM_ENGINE_FILTER) ----
# 1. VM_SLOT validation and heartbeat path
if (
  set -Eeuo pipefail
  RUN="$W/slot-run"; IN="$W/slot-in"; OUT="$W/slot-out"
  mkdir -p "$RUN" "$IN" "$OUT"
  S3_PREFIX=campaign-v1-m; VM_ROLE=j; VM_SLOT=m-cand-a
  PUT_KEY=
  s3_put() { PUT_KEY=$2; return 0; }
  log() { :; }
  eval "$(awk '/^slot_or_role\(\) \{/,/^\}/; /^heartbeat\(\) \{/,/^\}/' "$SCRIPT")"
  heartbeat BOOT
  [ "$PUT_KEY" = "campaign-v1-m/results/m-cand-a/BOOT.json" ]
  jq -e '.slot == "m-cand-a" and .role == "j" and .marker == "BOOT"' "$RUN/BOOT.json" >/dev/null
) > "$W/slot-hb.log" 2>&1; then
  ok "VM_SLOT: heartbeat pushes to results/m-cand-a/BOOT.json"
else
  fail "VM_SLOT heartbeat failed ($(cat "$W/slot-hb.log"))"
fi

# 2. Invalid VM_SLOT rejected
if VM_ROLE=j VM_SLOT="../bad" bash "$SCRIPT" --dry-run >/dev/null 2>&1; then
  fail "VM_SLOT must reject path traversal"
else
  ok "VM_SLOT rejects path traversal"
fi

# 3. h_inputs honors VM_NEEDS_CORPUS_ZST=0 and h_verify_inputs passes --no-corpus
if sed -n '/^h_inputs() {/,/^}/p' "$SCRIPT" | grep -q 'VM_NEEDS_CORPUS_ZST' \
   && sed -n '/^h_verify_inputs() {/,/^}/p' "$SCRIPT" | grep -q -- '--no-corpus'; then
  ok "h_inputs skips corpus when VM_NEEDS_CORPUS_ZST=0 and h_verify_inputs passes --no-corpus"
else
  fail "h_inputs / h_verify_inputs missing VM_NEEDS_CORPUS_ZST / --no-corpus support"
fi

# 4. VM_ENGINE_FILTER per-slot image selection
if (
  set -Eeuo pipefail
  eval "$(awk '/^image_filter_jq\(\) \{/,/^\}/' "$SCRIPT")"
  DEFS=$(image_filter_jq)
  cat > "$W/filter-manifest.json" <<'MJSON'
{
  "surch": {"tag": "campaign-v1/surch:sha-30c85e8"},
  "runM": {"baselineTag": "campaign-v1/surch:sha-6f21b85"},
  "es": {"image": "docker.elastic.co/elasticsearch/elasticsearch:8.6.1"},
  "images": [
    {"tag": "campaign-v1/es:8.6.1", "roles": ["j"], "file": "images/es.tar"},
    {"tag": "campaign-v1/surch:sha-30c85e8", "roles": ["j"], "file": "images/cand.tar"},
    {"tag": "campaign-v1/surch:sha-6f21b85", "roles": ["j"], "file": "images/base.tar"},
    {"tag": "alpine:3", "roles": ["j"], "file": "images/alpine.tar"}
  ]
}
MJSON
  pick() {
    jq -r --arg role j --arg filter "$1" "$DEFS"'
      (.surch.tag // "") as $surch_tag | (.runM.baselineTag // "") as $base_tag | (.es.tag // "campaign-v1/es:8.6.1") as $es_tag |
      .images[] | select((.roles // []) | index($role)) | select(matches_engine($filter; $surch_tag; $base_tag; $es_tag)) | .file' \
      "$W/filter-manifest.json" | sort | tr '\n' ','
  }
  [ "$(pick es)" = "images/es.tar," ]
  [ "$(pick surch-candidate)" = "images/alpine.tar,images/cand.tar," ]
  [ "$(pick surch-baseline)" = "images/alpine.tar,images/base.tar," ]
  [ "$(pick all)" = "images/alpine.tar,images/base.tar,images/cand.tar,images/es.tar," ]
) > "$W/filter.log" 2>&1; then
  ok "VM_ENGINE_FILTER selects exact per-slot images (es, surch-candidate, surch-baseline, all)"
else
  fail "VM_ENGINE_FILTER failed ($(cat "$W/filter.log"))"
fi

# 4bis. step_images et --image-select partagent image_select : mêmes archives.
if (
  set -Eeuo pipefail
  SI=$W/select; mkdir -p "$SI/in/images"
  jq '.images += [{tag:"matchid/matchid-backend:x", roles:["j-dataprep"], file:"images/dp.tar"},
                  {tag:"absente:1", roles:["j"], missing:true}]' "$W/filter-manifest.json" > "$SI/in/manifest.json"
  for f in es cand base alpine dp; do echo x > "$SI/in/images/$f.tar"; done
  eval "$(awk '/^image_filter_jq\(\) \{/,/^\}/; /^image_select\(\) \{/,/^\}/; /^step_images\(\) \{/,/^\}/' "$SCRIPT")"
  log() { :; }; die() { echo "die: $*" >&2; exit 1; }; is_hi_role() { return 1; }; image_identity() { :; }
  timeout() { shift; "$@"; }; docker() { printf '%s\n' "${3#"$IN/"}" >> "$SI/loaded"; }
  IN=$SI/in; VM_ROLE=j; FORCE=0; STATE=$SI
  for slot in m-build-w30 m-es; do
    for filter in es surch-candidate surch-baseline all; do
      : > "$SI/loaded"
      VM_SLOT=$slot VM_ENGINE_FILTER=$filter step_images
      VM_ROLE=j VM_SLOT=$slot VM_ENGINE_FILTER=$filter bash "$SCRIPT" --image-select="$IN/manifest.json" | cut -f2 > "$SI/selected"
      [ -s "$SI/selected" ]; cmp "$SI/loaded" "$SI/selected"
    done
  done
  # Run mm3 : le filtre surch-w30 ne retient rien, des deux côtés.
  jq 'del(.images[] | select(.roles == ["j-dataprep"]))' "$IN/manifest.json" > "$SI/m" && mv "$SI/m" "$IN/manifest.json"
  rc=0; VM_ROLE=j VM_SLOT=m-build-w30 VM_ENGINE_FILTER=surch-w30 bash "$SCRIPT" --image-select="$IN/manifest.json" || rc=$?
  [ "$rc" -eq 3 ]
  ! (VM_SLOT=m-build-w30 VM_ENGINE_FILTER=surch-w30 step_images)
) > "$W/select.log" 2>&1; then
  ok "--image-select et step_images retiennent les mêmes archives ; surch-w30 : zéro image (sortie 3)"
else
  fail "--image-select diffère de step_images ($(cat "$W/select.log"))"
fi

# 4ter. heartbeat.json périodique, exécuté avec un faux curl.
if (
  set -Eeuo pipefail
  HB=$W/hb; mkdir -p "$HB/bin" "$HB/run/steps" "$HB/out"
  cat > "$HB/bin/curl" <<'F'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$HB_LOG"
while [ $# -gt 0 ]; do [ "$1" = -T ] && cp "$2" "$HB_LOG.body"; shift; done
exit "$(cat "$HB_LOG.rc" 2>/dev/null || echo 0)"
F
  chmod 755 "$HB/bin/curl"
  export HB_LOG=$HB/curl.log PATH=$HB/bin:$PATH
  : > "$HB_LOG"
  printf 'BENCH_S3_ACCESS_KEY=x\nBENCH_S3_SECRET_KEY=y\nBENCH_S3_BUCKET=b\n' > "$HB/s3.env"
  RUN=$HB/run OUT=$HB/out STATE=$HB/run/steps S3_ENV_FILE=$HB/s3.env S3_ENDPOINT=http://127.0.0.1:9 S3_REGION=fr-par
  S3_PREFIX=campaign-v1-mm3 VM_ROLE=j VM_SLOT=m-build-w30 CURL_CONFIG=$RUN/curlrc curl_config_ready=0 HEARTBEAT_S=0.2
  log() { :; }; die() { echo "die: $*" > "$HB/died"; exit 1; }; fail_stop() { die "$@"; }
  eval "$(awk '/^HEARTBEAT_PID=$/; /^HEARTBEAT_CURLRC=/; /^(slot_or_role|s3_url)\(\) \{.*\}$/ {print; next}
    /^(load_s3_env|write_curl_config|s3_put|docs_loaded|heartbeat_tick|heartbeat_loop|heartbeat_stop)\(\) \{/,/^\}/' "$SCRIPT")"
  heartbeat_loop & HEARTBEAT_PID=$!
  trap heartbeat_stop EXIT
  attendre() { for _ in $(seq 1 50); do "$@" && return 0; sleep 0.1; done; return 1; }
  corps() { jq -e "$1" "$HB_LOG.body" >/dev/null 2>&1; }
  sleep 0.6
  [ ! -s "$HB_LOG" ]                       # rien avant la fin de l'étape s3env
  echo images > "$RUN/current-step"; : > "$STATE/s3env.done"
  attendre corps '.step == "images" and .docs_loaded == null and .slot == "m-build-w30" and (.at | length) == 20'
  grep -q 'b/campaign-v1-mm3/results/m-build-w30/heartbeat.json$' "$HB_LOG"
  echo run > "$RUN/current-step"
  echo '[run-j 11:58:08] dataprep(surch-w30): ingest tick #1 at 65s: {"http_code":200,"count":507957}' > "$OUT/bootstrap.log"
  echo '[run-j 11:59:08] dataprep(surch-w30): ingest tick #2 at 125s: {"http_code":0,"count":null}' >> "$OUT/bootstrap.log"
  attendre corps '.step == "run" and .docs_loaded == 507957'
  echo '[run-j 13:02:05] _count surch (build-surch-w30) : 26008333 / attendu 28917511' >> "$OUT/bootstrap.log"
  attendre corps '.docs_loaded == 26008333'
  # Poussée en échec, puis secret illisible : la boucle survit, rien ne meurt.
  echo 22 > "$HB_LOG.rc"; n=$(wc -l < "$HB_LOG"); sleep 0.8; [ "$(wc -l < "$HB_LOG")" -gt "$n" ]
  mv "$S3_ENV_FILE" "$S3_ENV_FILE.off"; sleep 0.6; kill -0 "$HEARTBEAT_PID"; [ ! -e "$HB/died" ]
  heartbeat_stop; sleep 0.3; ! kill -0 "$HEARTBEAT_PID" 2>/dev/null
  [ ! -e "$HEARTBEAT_CURLRC" ]
) > "$W/hb.log" 2>&1; then
  ok "heartbeat.json : étape et documents poussés après s3env, échecs de poussée sans effet, clés effacées"
else
  fail "heartbeat périodique ($(cat "$W/hb.log"))"
fi

# 5. stale_bucket_preflight checks results/<slot> only on serving slots (not snap/j), and snap/<subdir> on builders
if (
  set -Eeuo pipefail
  RUN="$W/stale-run"; mkdir -p "$RUN"
  S3_PREFIX=campaign-v1-m; CURL_CONFIG=/dev/null; RUN_ID=r1
  SEEN=
  log() { :; }; die() { echo "die: $*" >&2; exit 1; }; fail_stop() { echo "stop: $*" >&2; exit 1; }
  is_hi_role() { return 1; }; load_s3_env() { :; }
  s3_url() { printf '%s\n' "$1"; }
  timeout() { shift; "$@"; }
  curl() {
    local url="${@: -1}" out=""
    while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out=$2; shift; done
    SEEN="$SEEN $url"
    local n
    n=$(grep -o '<Key>' <<< "${LISTED:-}" | wc -l) || n=0
    if [[ -n ${RAW_PAGE:-} ]]; then printf '%s' "$RAW_PAGE" > "$out"; return; fi
    printf '<ListBucketResult><KeyCount>%s</KeyCount><IsTruncated>false</IsTruncated>%s</ListBucketResult>\n' "$n" "${LISTED:-}" > "$out"
  }
  eval "$(awk '/^s3_list_strict\(\) \{/,/^\}/; /^stale_s5cmd\(\) \{/,/^\}/; /^archive_stale_prefix\(\) \{/,/^\}/; /^stale_bucket_preflight\(\) \{/,/^\}/' "$SCRIPT")"
  VM_ROLE=j VM_SLOT=m-es M_SNAP_SUBDIR=m-es M_ROLE_MODE=serve
  stale_bucket_preflight
  [[ "$SEEN" == *"results/m-es/"* ]] && [[ "$SEEN" != *"snap/"* ]]
  SEEN=
  VM_ROLE=j VM_SLOT=m-build-es M_SNAP_SUBDIR=m-es M_ROLE_MODE=build
  stale_bucket_preflight
  [[ "$SEEN" == *"results/m-build-es/"* ]] && [[ "$SEEN" == *"snap/m-es/"* ]]
  # Signaux de la sentinelle : ceux de cette passe (r1) sont admis, ceux d'une
  # autre, ou tout autre objet, restent un état hérité.
  M_SNAP_SUBDIR= S=campaign-v1-m/results/m-build-es
  LISTED="<Contents><Key>$S/signals/r1/START.json</Key><Size>8</Size></Contents><Contents><Key>$S/signals/r1/journal/0000-20261225T144429Z.log</Key><Size>8</Size></Contents>"
  stale_bucket_preflight
  for autre in signals/r0/START.json signals/r1/fake signals/r1/journal/x.log BOOT.json zzz; do
    if (LISTED="$LISTED<Contents><Key>$S/$autre</Key><Size>1</Size></Contents>"; stale_bucket_preflight) 2> "$W/stale-autre.txt"; then exit 1; fi
    grep -q "^stop: stale-bucket-state" "$W/stale-autre.txt" || exit 1
  done
  for bad in '' '<KeyCount>1</KeyCount>' '<KeyCount>0</KeyCount><Contents/>' \
      '<KeyCount>0</KeyCount><KeyCount>0</KeyCount>' '<KeyCount>0</KeyCount><bad>' \
      '<KeyCount>0</KeyCount><IsTruncated>true</IsTruncated>'; do
    if (RAW_PAGE="<ListBucketResult>$bad<IsTruncated>false</IsTruncated></ListBucketResult>"; stale_bucket_preflight) 2>"$W/bad"; then exit 1; fi
    grep -q 'malformed listing' "$W/bad" || exit 1
  done
  for more in '' '<NextContinuationToken>repeat</NextContinuationToken>'; do
    if (RAW_PAGE="<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>true</IsTruncated>$more</ListBucketResult>"; stale_bucket_preflight) 2>"$W/bad"; then exit 1; fi
    grep -Eq 'malformed listing|pagination invalide' "$W/bad" || exit 1
  done
) > "$W/stale.log" 2>&1; then
  ok "stale_bucket_preflight uses results/<slot>/ and checks snap/<subdir>/ only for builders"
else
  fail "stale_bucket_preflight slot check failed ($(cat "$W/stale.log"))"
fi

# ---- 5bis. état hérité : archive-puis-continue, échec d'archivage arrête --
# Bucket factice sur disque + faux s5cmd (sync = copie d'arbre hors signaux du
# passage courant, rm = suppression du fichier). Cas A : l'ancien contenu est
# archivé sous results-stale/r1-prepass/, les originaux supprimés, les signaux
# de r1 intacts, et le passage continue. Cas B : copie impossible → arrêt
# propre stale-bucket-state, originaux conservés.
if (
  set -Eeuo pipefail
  SB=$W/stale-bucket; RUN=$W/stale-run2; mkdir -p "$RUN" "$SB"
  export SB SB_LOG=$W/stale-s5.log RUN_ID=r1
  : > "$SB_LOG"
  cat > "$W/fake-s5cmd" <<'F'
#!/usr/bin/env bash
printf 's5cmd %s\n' "$*" >> "$SB_LOG"
[ "${FAKE_S5_DIE:-0}" = "1" ] && { printf 's5cmd: panne simulée\n' >&2; exit 1; }
while [ "${1:-}" = --endpoint-url ]; do shift 2; done
cmd=${1:-}; shift || true
case "$cmd" in
  sync)
    src= dest=
    while [ $# -gt 0 ]; do
      case "$1" in
        --exclude) shift 2 ;;
        s3://*) [ -z "$src" ] && src=$1 || dest=$1; shift ;;
        *) shift ;;
      esac
    done
    sp=${src#s3://bucket/}; sp=${sp%\*}; dp=${dest#s3://bucket/}
    mkdir -p "$SB/$dp"
    ( cd "$SB/$sp" && find . -type f ) | while IFS= read -r f; do
      rel=${f#./}
      case "$rel" in "signals/$RUN_ID"/*) continue ;; esac
      mkdir -p "$SB/$dp/$(dirname -- "$rel")"
      cp "$SB/$sp/$rel" "$SB/$dp/$rel"
    done
    ;;
  rm)
    for a in "$@"; do
      case "$a" in s3://*) rm -f "$SB/${a#s3://bucket/}" ;; esac
    done
    ;;
  *) printf 's5cmd factice : commande %s\n' "$cmd" >&2; exit 2 ;;
esac
F
  chmod 755 "$W/fake-s5cmd"
  export S5CMD_BIN=$W/fake-s5cmd
  S3_PREFIX=campaign-v1; BENCH_S3_BUCKET=bucket; CURL_CONFIG=/dev/null
  S3_ENDPOINT=http://127.0.0.1:9; IN=$W/stale-in; TRUSTED=$W/stale-trusted
  log() { printf '[bootstrap] %s\n' "$*" >> "$W/stale-archive.log"; }
  die() { echo "die: $*" >&2; exit 1; }
  fail_stop() { echo "stop: $*" >&2; exit 1; }
  is_hi_role() { return 1; }; load_s3_env() { :; }
  s3_url() { printf '%s\n' "$1"; }
  timeout() { shift; "$@"; }
  curl() {
    local url="${@: -1}" out="" prev="" prefix rel
    while [ $# -gt 0 ]; do [ "$prev" = "-o" ] && out=$1; prev=$1; shift; done
    prefix=${url#*prefix=}; prefix=${prefix%%&*}
    local body_list="" n=0
    while IFS= read -r f; do
      rel=${f#"$SB"/}; body_list+="<Contents><Key>$rel</Key><Size>$(stat -c %s "$f")</Size></Contents>"; n=$((n + 1))
    done < <(find "$SB/$prefix" -type f 2>/dev/null | sort)
    printf '<ListBucketResult><KeyCount>%s</KeyCount><IsTruncated>false</IsTruncated>%s</ListBucketResult>\n' "$n" "$body_list" > "$out"
  }
  eval "$(awk '/^s3_list_strict\(\) \{/,/^\}/; /^stale_s5cmd\(\) \{/,/^\}/; /^archive_stale_prefix\(\) \{/,/^\}/; /^stale_bucket_preflight\(\) \{/,/^\}/' "$SCRIPT")"
  seed() {
    rm -rf "$SB"; mkdir -p "$SB/campaign-v1/results/a/signals/r1/journal" "$SB/campaign-v1/results/a/signals/r0"
    printf 'ancien\n' > "$SB/campaign-v1/results/a/BOOT.json"
    printf 'courant\n' > "$SB/campaign-v1/results/a/signals/r1/START.json"
    printf 'courant\n' > "$SB/campaign-v1/results/a/signals/r1/journal/0000-20261225T144429Z.log"
    printf 'autre passe\n' > "$SB/campaign-v1/results/a/signals/r0/START.json"
  }
  : > "$W/stale-archive.log"
  # Cas A : archive puis continue.
  seed
  VM_ROLE=a VM_SLOT= stale_bucket_preflight
  A="$SB/campaign-v1/results-stale/r1-prepass/results/a"
  [ -s "$A/BOOT.json" ] && [ -s "$A/signals/r0/START.json" ] \
    && [ ! -e "$A/signals/r1/START.json" ] && [ ! -e "$A/signals/r1/journal/0000-20261225T144429Z.log" ] \
    && [ ! -e "$SB/campaign-v1/results/a/BOOT.json" ] \
    && [ ! -e "$SB/campaign-v1/results/a/signals/r0/START.json" ] \
    && [ -s "$SB/campaign-v1/results/a/signals/r1/START.json" ] \
    && [ -s "$SB/campaign-v1/results/a/signals/r1/journal/0000-20261225T144429Z.log" ] \
    && grep -q 'results-stale/r1-prepass/results/a' "$W/stale-archive.log" \
    && grep -q 'sync' "$SB_LOG"
  # Cas B : copie impossible → arrêt propre, originaux conservés.
  seed; : > "$SB_LOG"
  rc=0
  ( export FAKE_S5_DIE=1; VM_ROLE=a VM_SLOT= stale_bucket_preflight ) 2> "$W/stale-die.txt" || rc=$?
  [ "$rc" -ne 0 ] && grep -q '^stop: stale-bucket-state' "$W/stale-die.txt" \
    && [ -s "$SB/campaign-v1/results/a/BOOT.json" ] \
    && [ ! -e "$SB/campaign-v1/results-stale/r1-prepass/results/a/BOOT.json" ]
) > "$W/stale-archive.out" 2>&1; then
  ok "état hérité : archivé sous results-stale/<RUN_ID>-prepass/ puis passage continué ; échec d'archivage → arrêt propre"
else
  fail "archivage de l'état hérité ($(cat "$W/stale-archive.out" 2>/dev/null | tail -5))"
fi

# ---- 5ter. correctif archivage 27/12 : copie relue avant suppression -----
# Cas reproduits par la relecture croisée Matchid Claude : a1 sync exit 0
# sans rien copier, a2 copie partielle ou taille différente, b objet anormal
# signals/<RUN_ID>/DONE.json conservé puis relisting strict, c réponse de
# listage tronquée, e slot m-build-w30 jamais archivé. Bucket factice sur
# disque, faux s5cmd à modes (noop/partial/sixediff/normal).
(
  set -Eeuo pipefail
  SB=$W/stale2-bucket; RUN=$W/stale2-run; mkdir -p "$RUN" "$SB"
  export SB SB_LOG=$W/stale2-s5.log RUN_ID=r1
  : > "$W/stale2-results.txt"
  verdict() {
    if [ "$1" = ok ]; then printf 'ok %s\n' "$2" >> "$W/stale2-results.txt"
    else printf 'ECHEC %s rc=%s\n' "$2" "${3:-?}" >> "$W/stale2-results.txt"; fi
  }
  cat > "$W/fake-s5cmd2" <<'F'
#!/usr/bin/env bash
printf 's5cmd %s\n' "$*" >> "$SB_LOG"
while [ "${1:-}" = --endpoint-url ]; do shift 2; done
cmd=${1:-}; shift || true
case "$cmd" in
  sync)
    src= dest=
    while [ $# -gt 0 ]; do
      case "$1" in
        --exclude) shift 2 ;;
        s3://*) [ -z "$src" ] && src=$1 || dest=$1; shift ;;
        *) shift ;;
      esac
    done
    sp=${src#s3://bucket/}; sp=${sp%\*}; dp=${dest#s3://bucket/}
    [ "${FAKE_SYNC_MODE:-normal}" = noop ] && exit 0
    mkdir -p "$SB/$dp"
    ( cd "$SB/$sp" && find . -type f ) | while IFS= read -r f; do
      rel=${f#./}
      case "$rel" in "signals/$RUN_ID"/*) continue ;; esac
      if [ "${FAKE_SYNC_MODE:-normal}" = partial ]; then
        case "$rel" in *BOOT*) ;; *) continue ;; esac
      fi
      mkdir -p "$SB/$dp/$(dirname -- "$rel")"
      cp "$SB/$sp/$rel" "$SB/$dp/$rel"
      if [ "${FAKE_SYNC_MODE:-normal}" = sixediff ] && [ "$rel" = autre.json ]; then
        printf 'X' >> "$SB/$dp/$rel"
      fi
    done
    ;;
  rm)
    for a in "$@"; do
      case "$a" in s3://*) rm -f "$SB/${a#s3://bucket/}" ;; esac
    done
    ;;
  *) printf 's5cmd factice : commande %s\n' "$cmd" >&2; exit 2 ;;
esac
F
  chmod 755 "$W/fake-s5cmd2"
  export S5CMD_BIN=$W/fake-s5cmd2
  S3_PREFIX=campaign-v1; BENCH_S3_BUCKET=bucket; CURL_CONFIG=/dev/null
  S3_ENDPOINT=http://127.0.0.1:9; IN=$W/stale2-in; TRUSTED=$W/stale2-trusted
  log() { printf '[bootstrap] %s\n' "$*" >> "$W/stale2-archive.log"; }
  die() { echo "die: $*" >&2; exit 1; }
  fail_stop() { echo "stop: $*" >&2; exit 1; }
  is_hi_role() { return 1; }; load_s3_env() { :; }
  s3_url() { printf '%s\n' "$1"; }
  timeout() { shift; "$@"; }
  curl() {
    local url="${@: -1}" out="" prev="" prefix rel
    while [ $# -gt 0 ]; do [ "$prev" = "-o" ] && out=$1; prev=$1; shift; done
    if [ "${RAW_TRUNC:-0}" = "1" ]; then printf '<ListBucketResult>' > "$out"; return 0; fi
    prefix=${url#*prefix=}; prefix=${prefix%%&*}
    local body_list="" n=0
    while IFS= read -r f; do
      rel=${f#"$SB"/}; body_list+="<Contents><Key>$rel</Key><Size>$(stat -c %s "$f")</Size></Contents>"; n=$((n + 1))
    done < <(find "$SB/$prefix" -type f 2>/dev/null | sort)
    printf '<ListBucketResult><KeyCount>%s</KeyCount><IsTruncated>false</IsTruncated>%s</ListBucketResult>\n' "$n" "$body_list" > "$out"
  }
  eval "$(awk '/^s3_list_strict\(\) \{/,/^\}/; /^stale_s5cmd\(\) \{/,/^\}/; /^archive_stale_prefix\(\) \{/,/^\}/; /^stale_bucket_preflight\(\) \{/,/^\}/' "$SCRIPT")"
  A="$SB/campaign-v1/results/a"; D="$SB/campaign-v1/results-stale/r1-prepass/results/a"
  # a1 : sync exit 0 sans rien copier → fail_stop, originaux intacts, aucun
  # journal « archivé » (avant correctif : originaux supprimés, journal menti).
  rm -rf "$SB"; mkdir -p "$A/signals/r1"
  printf 'ancien\n' > "$A/BOOT.json"; printf 'courant\n' > "$A/signals/r1/START.json"
  : > "$W/stale2-archive.log"; : > "$SB_LOG"
  rc=0; ( export FAKE_SYNC_MODE=noop; VM_ROLE=a VM_SLOT= stale_bucket_preflight ) 2> "$W/stale2-a1.err" || rc=$?
  if [ "$rc" -ne 0 ] && grep -q '^stop: stale-bucket-state' "$W/stale2-a1.err" \
     && [ -s "$A/BOOT.json" ] && [ -s "$A/signals/r1/START.json" ] \
     && ! grep -q 'archivé' "$W/stale2-archive.log" && ! grep -q 'bucket propre' "$W/stale2-archive.log"; then
    verdict ok a1
  else verdict ECHEC a1 "$rc"; fi
  # a2 (taille) : copie d'une clé de taille différente → aucune suppression.
  rm -rf "$SB"; mkdir -p "$A"
  printf 'ancien\n' > "$A/BOOT.json"; printf 'autre\n' > "$A/autre.json"
  : > "$W/stale2-archive.log"; : > "$SB_LOG"
  rc=0; ( export FAKE_SYNC_MODE=sixediff; VM_ROLE=a VM_SLOT= stale_bucket_preflight ) 2> "$W/stale2-a2s.err" || rc=$?
  if [ "$rc" -ne 0 ] && grep -q '^stop: stale-bucket-state' "$W/stale2-a2s.err" \
     && [ -s "$A/BOOT.json" ] && [ -s "$A/autre.json" ] \
     && ! grep -q 'archivé' "$W/stale2-archive.log"; then
    verdict ok a2s
  else verdict ECHEC a2s "$rc"; fi
  # a2 (partielle) : une clé absente de la copie → aucune suppression, même
  # de la clé pourtant bien copiée (vérification complète avant suppression).
  rm -rf "$SB"; mkdir -p "$A"
  printf 'ancien\n' > "$A/BOOT.json"; printf 'autre\n' > "$A/autre.json"
  : > "$W/stale2-archive.log"; : > "$SB_LOG"
  rc=0; ( export FAKE_SYNC_MODE=partial; VM_ROLE=a VM_SLOT= stale_bucket_preflight ) 2> "$W/stale2-a2p.err" || rc=$?
  if [ "$rc" -ne 0 ] && grep -q '^stop: stale-bucket-state' "$W/stale2-a2p.err" \
     && [ -s "$A/BOOT.json" ] && [ -s "$A/autre.json" ] \
     && ! grep -q 'archivé' "$W/stale2-archive.log"; then
    verdict ok a2p
  else verdict ECHEC a2p "$rc"; fi
  # b : DONE.json sous signals/<RUN_ID>/ — exclu de copie/suppression par
  # l'archivage, puis le relisting strict le refuse : fail_stop, objet préservé.
  rm -rf "$SB"; mkdir -p "$A/signals/r1"
  printf 'ancien\n' > "$A/BOOT.json"
  printf 'courant\n' > "$A/signals/r1/START.json"; printf 'anormal\n' > "$A/signals/r1/DONE.json"
  : > "$W/stale2-archive.log"; : > "$SB_LOG"
  rc=0; ( export FAKE_SYNC_MODE=normal; VM_ROLE=a VM_SLOT= stale_bucket_preflight ) 2> "$W/stale2-b.err" || rc=$?
  if [ "$rc" -ne 0 ] && grep -q '^stop: stale-bucket-state' "$W/stale2-b.err" \
     && [ -s "$A/signals/r1/DONE.json" ] && [ -s "$A/signals/r1/START.json" ] \
     && [ ! -e "$A/BOOT.json" ] && [ -s "$D/BOOT.json" ]; then
    verdict ok b
  else verdict ECHEC b "$rc"; fi
  # c : réponse de listage tronquée (<ListBucketResult> seul) → échec bruyant,
  # jamais « bucket propre » ni « vérifié ».
  rm -rf "$SB"; mkdir -p "$A"; printf 'ancien\n' > "$A/BOOT.json"
  : > "$W/stale2-archive.log"; : > "$SB_LOG"
  rc=0; ( export RAW_TRUNC=1; VM_ROLE=a VM_SLOT= stale_bucket_preflight ) 2> "$W/stale2-c.err" || rc=$?
  if [ "$rc" -ne 0 ] && grep -q 'malformed listing' "$W/stale2-c.err" \
     && ! grep -q 'bucket propre' "$W/stale2-archive.log" && ! grep -q 'vérifié' "$W/stale2-archive.log"; then
    verdict ok c
  else verdict ECHEC c "$rc"; fi
  # e : slot m-build-w30 jamais archivé — refus avant tout sync/suppression.
  W30="$SB/campaign-v1/results/m-build-w30"
  rm -rf "$SB"; mkdir -p "$W30"; printf 'ancien\n' > "$W30/BOOT.json"
  : > "$W/stale2-archive.log"; : > "$SB_LOG"
  rc=0; ( export FAKE_SYNC_MODE=normal; VM_ROLE=j VM_SLOT=m-build-w30 M_SNAP_SUBDIR= M_ROLE_MODE=serve stale_bucket_preflight ) 2> "$W/stale2-e.err" || rc=$?
  if [ "$rc" -ne 0 ] && grep -q '^stop: stale-bucket-state' "$W/stale2-e.err" && grep -q 'm-build-w30' "$W/stale2-e.err" \
     && ! grep -q 'sync' "$SB_LOG" && [ -s "$W30/BOOT.json" ] \
     && [ ! -e "$SB/campaign-v1/results-stale/r1-prepass/results/m-build-w30/BOOT.json" ]; then
    verdict ok e
  else verdict ECHEC e "$rc"; fi
) > "$W/stale2.out" 2>&1
for cas in a1 a2s a2p b c e; do
  if grep -qx "ok $cas" "$W/stale2-results.txt" 2>/dev/null; then
    case "$cas" in
      a1) ok "archivage a1 : sync sans copie (exit 0) → arrêt, originaux intacts, aucun « archivé »" ;;
      a2s) ok "archivage a2 : taille différente à la copie → aucune suppression non vérifiée" ;;
      a2p) ok "archivage a2 : copie partielle → aucune suppression non vérifiée" ;;
      b) ok "archivage b : DONE.json dans signals/<RUN_ID>/ → relisting strict arrête, objet préservé" ;;
      c) ok "archivage c : listage tronqué → échec bruyant, jamais « vérifié vide »" ;;
      e) ok "archivage e : slot m-build-w30 jamais archivé (refus avant sync)" ;;
    esac
  else
    fail "archivage 27/12 cas $cas ($(grep "^ECHEC $cas" "$W/stale2-results.txt" 2>/dev/null); $(tail -2 "$W/stale2.out"))"
  fi
done

if [ "$RC" -eq 0 ]; then
  printf 'PASS bootstrap.test.sh (%s)\n' "$W"
else
  printf 'FAIL bootstrap.test.sh — voir %s\n' "$W"
fi
exit "$RC"
