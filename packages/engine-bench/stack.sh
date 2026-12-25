#!/usr/bin/env bash
# Référence 10 000 — pilotage de la pile de comparaison
# deces-backend/Elasticsearch 8.6.1 vs deces-backend/surch.
# Voir tmp/studies/es-to-rust/test-plan-v1.md (lot 1).
#
#   ./stack.sh up        construit si besoin, démarre, attend /readiness
#   ./stack.sh verify    barrières du lot 1 : ports, alias du proxy, quota de
#                        banc, moteurs, index concrets, recherche positive par
#                        le backend, zéro erreur moteur dans les journaux
#   ./stack.sh oracle    charge la tranche et rejoue les 17 requêtes
#                        (b1_oracle --strict-hits) : exige 17 exécutées,
#                        0 ignorée, 0 divergence, puis relit _count
#   ./stack.sh proxy [report|reset] [min-échanges] [passages-es] [passages-surch]
#                        barrières du proxy enregistreur (5xx=0, retries=0,
#                        DSL identique, curseurs de scroll)
#   ./stack.sh search    recherche positive par chaque API (18080/18081)
#   ./stack.sh status    état des conteneurs, moteurs, compteurs
#   ./stack.sh counts    /deces/_count des deux moteurs
#   ./stack.sh replay [--smoke|profil.json]  rejeu API (lot 4) dans $OUT/api-10k
#   ./stack.sh ext-up <es|surch> <conteneur-moteur> <réseau> [index]
#                        backend externe branché sur un moteur lancé ailleurs
#                        (campaign/compose.ext.yml, B8) ; ext-down <es|surch>
#                        arrête cette pile, volumes compris
#   ./stack.sh env       écrit $BENCH_CACHE/bench.env (OUT, CARGO_TARGET_DIR)
#   ./stack.sh logs [s]  journaux du projet compose
#   ./stack.sh down      arrête la pile (volumes conservés) · reset : volumes
#                        supprimés ; build[-backend|-surch] reconstruit les images
#
# Chemins partagés : tout ce qui est compilé ou écrit va dans BENCH_CACHE,
# hors de /tmp et hors du worktree (`<racine matchID>/tmp/bench-cache` par
# défaut, en 700, surchargeable) ; `./stack.sh env` écrit $BENCH_CACHE/bench.env
# pour que tous les lots partagent OUT et CARGO_TARGET_DIR (revue point 10) :
# `source "$BENCH_CACHE/bench.env"`.
#
# Rien hors de cette pile n'est touché : toutes les commandes passent par
# `docker compose -p engine-bench-ref10k`. surch (~/src/surch) n'est jamais
# modifié : les binaires vont dans $BENCH_CACHE (hors dépôt).
set -euo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
MATCHID_SRC=$(cd -- "$B/../.." && pwd)
BACKEND_SRC="$MATCHID_SRC/packages/deces-backend"
SURCH_SRC="${SURCH_SRC:-$HOME/src/surch}"
SURCH_FIXTURES="${SURCH_FIXTURES:-$SURCH_SRC/tests/matchid_compat}"
# Tout ce qui est compilé ou écrit pendant le banc va hors du dépôt ET hors de
# /tmp (revue exec-fix2 §3) : cache sous `<racine matchID>/tmp/bench-cache`, en
# 700, résolu par chemins.mjs (une seule source de vérité avec les scripts Node).
if [ -z "${BENCH_CACHE:-}" ]; then
  if ! command -v node >/dev/null 2>&1; then
    printf 'ERREUR: commande manquante : node (résolution de BENCH_CACHE)\n' >&2
    exit 1
  fi
  BENCH_CACHE=$(node "$B/chemins.mjs" --cache)
fi
mkdir -p "$BENCH_CACHE"
chmod 700 "$BENCH_CACHE"
OUT="${OUT:-$BENCH_CACHE/out}"
PROJECT=engine-bench-ref10k

export BENCH_BACKEND_IMAGE="${BENCH_BACKEND_IMAGE:-matchid/deces-backend:engine-bench-ref10k}"
export BENCH_SURCH_IMAGE="${BENCH_SURCH_IMAGE:-engine-bench/surch-api:ref10k}"
export BENCH_BACKEND_VERSION="${BENCH_BACKEND_VERSION:-ref10k}"
export BENCH_REFS_DIR="${BENCH_REFS_DIR:-$B/refs}"
export BENCH_ES_PORT="${BENCH_ES_PORT:-19200}"
export BENCH_SURCH_PORT="${BENCH_SURCH_PORT:-17700}"
export BENCH_ES_API_PORT="${BENCH_ES_API_PORT:-18080}"
export BENCH_SURCH_API_PORT="${BENCH_SURCH_API_PORT:-18081}"
# Proxys enregistreurs : ports publiés distincts des moteurs (revue point 5).
export BENCH_ES_PROXY_PORT="${BENCH_ES_PROXY_PORT:-19201}"
export BENCH_SURCH_PROXY_PORT="${BENCH_SURCH_PROXY_PORT:-17701}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$BENCH_CACHE/cargo}"

ES_URL="${ES_URL:-http://127.0.0.1:$BENCH_ES_PORT}"
SURCH_URL="${SURCH_URL:-http://127.0.0.1:$BENCH_SURCH_PORT}"
ES_API="http://127.0.0.1:$BENCH_ES_API_PORT"
SURCH_API="http://127.0.0.1:$BENCH_SURCH_API_PORT"
ES_PROXY="http://127.0.0.1:$BENCH_ES_PROXY_PORT"
SURCH_PROXY="http://127.0.0.1:$BENCH_SURCH_PROXY_PORT"
API_PATH=/deces/api/v1
PROXY_PREFIX=/__bench_proxy
# Identité publique de la tranche, utilisée comme témoin positif.
TEMOIN_NOM=RUMIANO
TEMOIN_PRENOM=FERNANDO
TEMOIN_UID=ins_0000001

ORACLE="${ORACLE:-$BENCH_CACHE/cargo/release/b1_oracle}"
SURCH_API_BIN="${SURCH_API_BIN:-$BENCH_CACHE/cargo/release/surch-api}"
SLICE="$SURCH_FIXTURES/deces/slice-10000-backend.ndjson.gz"
MAPPING="$SURCH_FIXTURES/deces/mapping_real.json"
REPLAY="$SURCH_FIXTURES/replays/deces_backend.json"
EXPECTED_COUNT=10000

COMPOSE=(docker compose --project-name "$PROJECT" --project-directory "$B" --env-file "$B/.env" -f "$B/compose.yml")

say()  { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die()  { printf 'ERREUR: %s\n' "$*" >&2; exit 1; }

need() {
  command -v "$1" >/dev/null 2>&1 || die "commande manquante : $1"
}

# Le backend de référence charge au démarrage quatre référentiels depuis /refs :
# wikidata.json, communes.json, disposable-mail.txt, userDB.json. Sans
# wikidata.json, `wikidata` vaut undefined et `buildResultSingle` lève sur
# `wikidata[id]` : TOUTE recherche avec au moins un résultat répond 500
# (constaté 500 sur les deux piles, identique). Les originaux sont dans
# data/ du dépôt principal (non versionné) ; ils sont copiés ici, ignorés par
# git, jamais affichés.
ensure_refs() {
  local src="${MATCHID_DATA:-$HOME/src/matchID/matchID/data}" f manquant=0
  for f in wikidata.json communes.json disposable-mail.txt userDB.json; do
    [ -f "$BENCH_REFS_DIR/$f" ] && continue
    if [ ! -f "$src/$f" ]; then
      say "  ATTENTION référentiel absent : $src/$f (MATCHID_DATA)"; manquant=1; continue
    fi
    cp "$src/$f" "$BENCH_REFS_DIR/$f"
    chmod 600 "$BENCH_REFS_DIR/$f"
    say "  ok   référentiel copié pour /refs : $f"
  done
  [ "$manquant" -eq 0 ] || die "référentiels incomplets dans $src : la recherche du backend répondrait 500"
  return 0
}

ensure_env() {
  need docker
  need curl
  need jq
  need node
  docker compose version >/dev/null 2>&1 || die "plugin docker compose absent"
  if [ ! -f "$B/.env" ]; then
    step "génération de $B/.env (secrets locaux, jamais affichés)"
    ( umask 077
      {
        printf 'BENCH_TOKEN_KEY=%s\n' "$(openssl rand -base64 32)"
        printf 'BENCH_TOKEN_USER=%s\n' 'bench-operator@example.invalid'
        printf 'BENCH_TOKEN_PASSWORD=%s\n' "$(openssl rand -base64 24)"
      } > "$B/.env"
    )
    chmod 600 "$B/.env"
    say "ok : .env créé (600)"
  fi
  mkdir -p "$BENCH_CACHE" "$BENCH_REFS_DIR" "$OUT"
  chmod 700 "$BENCH_CACHE"
  ensure_refs
  # Valeurs partagées entre lots : un seul OUT, un seul CARGO_TARGET_DIR, hors
  # dépôt et stables d'un shell à l'autre (revue point 10). Aucun secret ici.
  cat > "$BENCH_CACHE/bench.env" <<BENCHENV
# Généré par packages/engine-bench/stack.sh — source hors dépôt.
export BENCH="$B"
export SURCH_SRC="$SURCH_SRC"
export SURCH_FIXTURES="$SURCH_FIXTURES"
export BENCH_CACHE="$BENCH_CACHE"
export OUT="$OUT"
export CARGO_TARGET_DIR="$CARGO_TARGET_DIR"
export ORACLE="$ORACLE"
export BIN_SURCH_API="$SURCH_API_BIN"
export ES_URL="$ES_URL"
export SURCH_URL="$SURCH_URL"
export ES_API="$ES_API"
export SURCH_API="$SURCH_API"
export ES_PROXY="$ES_PROXY"
export SURCH_PROXY="$SURCH_PROXY"
BENCHENV
}

# --- barrières -----------------------------------------------------------
# Recherche positive rendue PAR le backend : ni /readiness ni _count ne
# prouvent qu'il sert l'index (revue point 3). `runRequest` transforme toute
# erreur moteur en 200 vide (`runRequest.ts:55-67`), donc on exige un total > 0
# et zéro `elasticsearchError` dans les journaux depuis la recherche positive
# elle-même (les erreurs d'avant le chargement de l'index ne comptent pas).
recherche_positive() {
  local url="$1" sortie="$2" statut total
  statut=$(curl -sS -o "$sortie" -w '%{http_code}' \
    "$url$API_PATH/search?lastName=$TEMOIN_NOM&firstName=$TEMOIN_PRENOM" 2>/dev/null || echo 000)
  total=$(jq -r '.response.total // "absent"' "$sortie" 2>/dev/null || echo illisible)
  printf '%s %s\n' "$statut" "$total"
}

verifier_recherche_positive() {
  local fail=0 fichier statut total label url
  # Les erreurs moteur sont comptées à partir de maintenant : un journal cumulé
  # garde les erreurs d'avant le chargement de l'index.
  date -u +%Y-%m-%dT%H:%M:%SZ > "$BENCH_CACHE/depuis-recherche"
  for pair in "es:$ES_API" "surch:$SURCH_API"; do
    label="${pair%%:*}"
    url="${pair#*:}"
    fichier=$(mktemp -p "$BENCH_CACHE" recherche-XXXXXXXX.css)
    { read -r statut total; } < <(recherche_positive "$url" "$fichier")
    if [ "$statut" = "200" ] && [ -n "$total" ] && [ "$total" != "0" ] && [ "$total" != "absent" ] && [ "$total" != "illisible" ]; then
      say "  ok   $label /search positif par le backend (statut=$statut, total=$total)"
    else
      say "  ECHEC $label /search par le backend : statut=$statut total=$total (l'index n'est pas servi)"; fail=1
    fi
    rm -f "$fichier"
  done
  return "$fail"
}

# Erreurs vues par le client : `maxRetries: 3` masque les 502/503/504, d'où le
# comptage dans les journaux ET dans le proxy (revue points 3 et 5).
# Toute clé `*Error` du journal JSON backend compte, hors résolution d'alias, et
# un `docker logs` en échec bloque au lieu de rendre 0 (revue exec-fix2 §1.1 et
# §1.2) : le comptage est fait par journaux.mjs, partagé avec replay.mjs.
verifier_journaux() {
  local depuis="${1:-}" sortie
  if sortie=$(node "$B/journaux.mjs" --depuis "$depuis" \
        --conteneur engine-bench-backend-es \
        --conteneur engine-bench-backend-surch 2>&1); then
    say "  ok   journaux backend : aucune erreur hors résolution d'alias"
    printf '%s\n' "$sortie" | sed 's/^/       /'
    return 0
  fi
  say "  ECHEC journaux backend : erreur bloquante ou collecte impossible"
  printf '%s\n' "$sortie" | sed 's/^/       /'
  return 1
}

proxy_stats() {
  local base="$1"
  curl -fsS "$base$PROXY_PREFIX/stats" 2>/dev/null
}

proxy_reset() {
  local base="$1"
  curl -fsS -X DELETE -o /dev/null "$base$PROXY_PREFIX/stats" 2>/dev/null || true
}

# `deces` doit être un index concret, pas un alias : sans --skip-bootstrap
# l'oracle supprime et recrée l'index (revue point 4).
index_concret() {
  local url="$1" alias
  alias=$(curl -sS -o /dev/null -w '%{http_code}' "$url/_alias/deces" 2>/dev/null || echo 000)
  if [ "$alias" = "404" ]; then
    say "  ok   $url : deces est un index concret (aucun alias)"
    return 0
  fi
  say "  ECHEC $url : _alias/deces répond $alias (alias, attendu index concret)"
  return 1
}

image_exists() { docker image inspect "$1" >/dev/null 2>&1; }

build_backend() {
  step "image backend : $BENCH_BACKEND_IMAGE"
  local stage="$BENCH_CACHE/build/backend"
  [ -f "$BACKEND_SRC/Dockerfile" ] || die "Dockerfile backend introuvable : $BACKEND_SRC"
  mkdir -p "$stage"
  # Le Dockerfile copie ${DATA_DIR} dans l'image : on fournit un répertoire
  # vide (les vrais référentiels arrivent par le montage /refs en lecture
  # seule, identiques pour les deux piles).
  rsync -a --delete \
    --exclude node_modules --exclude dist --exclude .git \
    "$BACKEND_SRC/" "$stage/"
  mkdir -p "$stage/data"
  # NPM_VERBOSE=1 : sans lui `npm ci` sort en erreur 1 dans ce Dockerfile.
  docker build \
    -f "$stage/Dockerfile" --target production \
    --build-arg DATA_DIR=data \
    --build-arg app_path=app \
    --build-arg app_name=deces-backend \
    --build-arg app_ver="$BENCH_BACKEND_VERSION" \
    --build-arg port=8080 \
    --build-arg NPM_VERBOSE=1 \
    --build-arg NPM_AUDIT_DRY_RUN=true \
    -t "$BENCH_BACKEND_IMAGE" "$stage"
  docker image inspect --format 'image backend {{.Id}}' "$BENCH_BACKEND_IMAGE"
}

build_surch() {
  need cargo
  [ -d "$SURCH_SRC" ] || die "dépôt surch introuvable : $SURCH_SRC"
  step "binaires surch (CARGO_TARGET_DIR=$BENCH_CACHE/cargo, dépôt en lecture seule)"
  ( cd "$SURCH_SRC" && CARGO_TARGET_DIR="$BENCH_CACHE/cargo" \
      cargo build --release --locked -p surch-api --bin surch-api -p surch-demo --bin b1_oracle )
  [ -x "$SURCH_API_BIN" ] || die "binaire absent : $SURCH_API_BIN"
  [ -x "$ORACLE" ] || die "binaire absent : $ORACLE"
  step "image surch : $BENCH_SURCH_IMAGE"
  local stage="$BENCH_CACHE/image/surch-api"
  mkdir -p "$stage"
  cp "$SURCH_API_BIN" "$stage/surch-api"
  docker build -f "$B/surch.Dockerfile" -t "$BENCH_SURCH_IMAGE" "$stage"
  docker image inspect --format 'image surch {{.Id}}' "$BENCH_SURCH_IMAGE"
}

wait_ready() {
  local url="$1" name="$2" deadline=$(( $(date +%s) + ${3:-180} ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if curl -fsS -o /dev/null "$url$API_PATH/readiness" 2>/dev/null; then
      say "ok : $name /readiness 200 ($url$API_PATH)"
      return 0
    fi
    sleep 2
  done
  die "$name /readiness toujours indisponible ($url$API_PATH) — voir ./stack.sh logs"
}

count_of() {
  local url="$1"
  curl -sS "$url/deces/_count" 2>/dev/null | jq -r '.count // (if .error then "erreur:" + (.error.type // "?") else "?" end)' 2>/dev/null || printf 'injoignable\n'
}

cmd_engines() {
  step "moteurs"
  local es_root surch_root
  es_root=$(curl -fsS "$ES_URL/" 2>/dev/null || true)
  surch_root=$(curl -fsS "$SURCH_URL/" 2>/dev/null || true)
  printf '  ES    %s : version=%s distribution=%s\n' "$ES_URL" \
    "$(printf '%s' "$es_root" | jq -r '.version.number // "?"')" \
    "$(printf '%s' "$es_root" | jq -r '.version.distribution // "?"')"
  printf '  surch %s : version=%s distribution=%s surch=%s\n' "$SURCH_URL" \
    "$(printf '%s' "$surch_root" | jq -r '.version.number // "?"')" \
    "$(printf '%s' "$surch_root" | jq -r '.version.distribution // "?"')" \
    "$(printf '%s' "$surch_root" | jq -r '.surch_version // "?"')"
  local product
  product=$(curl -fsS -D- -o /dev/null "$SURCH_URL/" 2>/dev/null | tr -d '\r' | awk -F': ' 'tolower($1)=="x-elastic-product"{print $2}')
  printf '  surch x-elastic-product=%s\n' "${product:-absent}"
  printf '  images : es=%s surch=%s\n' \
    "$(docker inspect --format '{{.Config.Image}}' engine-bench-es 2>/dev/null || echo absente)" \
    "$(docker inspect --format '{{.Config.Image}}' engine-bench-surch 2>/dev/null || echo absente)"
}

cmd_counts() {
  step "compteurs /deces/_count"
  printf '  ES    %s -> %s\n' "$ES_URL"   "$(count_of "$ES_URL")"
  printf '  surch %s -> %s\n' "$SURCH_URL" "$(count_of "$SURCH_URL")"
}

cmd_status() {
  "${COMPOSE[@]}" ps || true
  cmd_engines
  cmd_counts
  step "readiness"
  printf '  ES    %s -> %s\n' "$ES_API$API_PATH/readiness" "$(curl -sS -o /dev/null -w '%{http_code}' "$ES_API$API_PATH/readiness" 2>/dev/null || echo injoignable)"
  printf '  surch %s -> %s\n' "$SURCH_API$API_PATH/readiness" "$(curl -sS -o /dev/null -w '%{http_code}' "$SURCH_API$API_PATH/readiness" 2>/dev/null || echo injoignable)"
}

cmd_up() {
  ensure_env
  local rebuild=0
  [ "${1:-}" = "--build" ] && rebuild=1
  if [ "$rebuild" = 1 ] || ! image_exists "$BENCH_BACKEND_IMAGE"; then
    build_backend
  else
    say "image backend déjà présente : $BENCH_BACKEND_IMAGE"
  fi
  if [ "$rebuild" = 1 ] || ! image_exists "$BENCH_SURCH_IMAGE"; then
    build_surch
  else
    say "image surch déjà présente : $BENCH_SURCH_IMAGE"
  fi
  step "démarrage de la pile $PROJECT"
  "${COMPOSE[@]}" up -d --wait --wait-timeout 240
  wait_ready "$ES_API" "backend-es" 180
  wait_ready "$SURCH_API" "backend-surch" 180
  cmd_status
  say ""
  say "Les moteurs sont publiés pour l'oracle : ES=$ES_URL surch=$SURCH_URL"
  say "Tranche non chargée : lancer ./stack.sh oracle (bootstrap + 17 requêtes)."
}

cmd_verify() {
  ensure_env
  local fail=0
  step "critères du lot 1"

  local es_version
  es_version=$(curl -fsS "$ES_URL/" 2>/dev/null | jq -r '.version.number // ""' 2>/dev/null || true)
  if [ "$es_version" = "8.6.1" ]; then
    say "  ok   image ES 8.6.1 ($ES_URL)"
  else
    say "  ECHEC image ES : version.number='$es_version' (attendu 8.6.1 depuis $ES_URL)"; fail=1
  fi

  local product
  product=$(curl -fsS -D- -o /dev/null "$SURCH_URL/" 2>/dev/null | tr -d '\r' | awk -F': ' 'tolower($1)=="x-elastic-product"{print $2}')
  if [ "$product" = "Elasticsearch" ]; then
    say "  ok   surch avec SURCH_ELASTIC_PRODUCT_COMPAT=1 (x-elastic-product: Elasticsearch)"
  else
    say "  ECHEC surch : x-elastic-product='${product:-absent}' ($SURCH_URL)"; fail=1
  fi

  local img_es img_surch
  img_es=$(docker inspect --format '{{.Image}}' engine-bench-backend-es 2>/dev/null || true)
  img_surch=$(docker inspect --format '{{.Image}}' engine-bench-backend-surch 2>/dev/null || true)
  if [ -n "$img_es" ] && [ "$img_es" = "$img_surch" ]; then
    say "  ok   même digest backend sur les deux piles ($img_es)"
  else
    say "  ECHEC digest backend : es='$img_es' surch='$img_surch'"; fail=1
  fi

  local refs_es refs_surch
  refs_es=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/refs"}}{{.Source}}{{end}}{{end}}' engine-bench-backend-es 2>/dev/null || true)
  refs_surch=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/refs"}}{{.Source}}{{end}}{{end}}' engine-bench-backend-surch 2>/dev/null || true)
  if [ -n "$refs_es" ] && [ "$refs_es" = "$refs_surch" ]; then
    say "  ok   mêmes référentiels montés (/refs <- $refs_es)"
  else
    say "  ECHEC référentiels : es='$refs_es' surch='$refs_surch'"; fail=1
  fi

  local st dep_es dep_redis pair label url readiness
  # Fichier temporaire unique dans le cache : plus de chemin fixe et prévisible
  # dans /tmp (revue exec-fix2 §4).
  readiness=$(mktemp -p "$BENCH_CACHE" readiness-XXXXXXXX.json)
  for pair in "ES:$ES_API" "surch:$SURCH_API"; do
    label="${pair%%:*}"
    url="${pair#*:}"
    st=$(curl -sS -o "$readiness" -w '%{http_code}' "$url$API_PATH/readiness" 2>/dev/null || echo 000)
    dep_es=$(jq -r '.dependencies.elasticsearch // "?"' "$readiness" 2>/dev/null || echo '?')
    dep_redis=$(jq -r '.dependencies.redis // "?"' "$readiness" 2>/dev/null || echo '?')
    if [ "$st" = "200" ] && [ "$dep_es" = "true" ] && [ "$dep_redis" = "true" ]; then
      say "  ok   $label /readiness 200 (elasticsearch=$dep_es redis=$dep_redis)"
    else
      say "  ECHEC $label /readiness $st (elasticsearch=$dep_es redis=$dep_redis)"; fail=1
    fi
  done
  rm -f "$readiness"

  # Correspondances de ports (revue point 1) : le backend code en dur
  # `http://elasticsearch:9200`, donc surch doit écouter sur 9200 dans son
  # réseau, et l'hôte publie 17700 ; le proxy publie 19201 / 17701.
  local surch_port
  surch_port=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' engine-bench-surch 2>/dev/null | grep '^SURCH_PORT=' | cut -d= -f2)
  if [ "$surch_port" = "9200" ]; then
    say "  ok   surch écoute sur 9200 dans son réseau (SURCH_PORT=9200, hôte $BENCH_SURCH_PORT)"
  else
    say "  ECHEC surch : SURCH_PORT='$surch_port' (attendu 9200, le backend code en dur elasticsearch:9200)"; fail=1
  fi

  local published
  published=$(docker inspect --format '{{range $p, $c := .NetworkSettings.Ports}}{{range $c}}{{.HostIp}}:{{.HostPort}} {{end}}{{end}}' engine-bench-surch 2>/dev/null | tr ' ' '\n' | grep -c ":$BENCH_SURCH_PORT$")
  if [ "${published:-0}" -ge 1 ]; then
    say "  ok   surch publié sur 127.0.0.1:$BENCH_SURCH_PORT"
  else
    say "  ECHEC surch : port hôte $BENCH_SURCH_PORT non publié"; fail=1
  fi

  # Quota anonyme (revue point 2) : à 150 requêtes par IP, un rejeu de 10 000
  # cas rend des 422 identiques des deux côtés, donc un faux vert.
  local tmp_max
  tmp_max=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' engine-bench-backend-es 2>/dev/null | grep '^BACKEND_TMP_MAX=' | cut -d= -f2)
  if [ -n "$tmp_max" ] && [ "$tmp_max" -ge 1000 ] 2>/dev/null; then
    say "  ok   quota anonyme de banc levé (BACKEND_TMP_MAX=$tmp_max)"
  else
    say "  ECHEC BACKEND_TMP_MAX='$tmp_max' : un rejeu depuis une IP serait banni (faux vert)"; fail=1
  fi

  # Proxy enregistreur (revue point 5) : c'est lui qui porte l'alias
  # `elasticsearch`, sinon les 5xx et les retries du client restent invisibles.
  local ip_proxy ip_backend ip_moteur
  ip_proxy=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' engine-bench-proxy-es 2>/dev/null)
  ip_backend=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' engine-bench-proxy-surch 2>/dev/null)
  ip_moteur=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' engine-bench-es 2>/dev/null)
  local resolu
  resolu=$(docker exec engine-bench-backend-es getent hosts elasticsearch 2>/dev/null | awk '{print $1}')
  if [ -n "$ip_proxy" ] && [ "$resolu" = "$ip_proxy" ] && [ "$resolu" != "$ip_moteur" ]; then
    say "  ok   backend-es résout elasticsearch -> proxy $ip_proxy (moteur $ip_moteur)"
  else
    say "  ECHEC alias elasticsearch côté ES : résolu='$resolu' proxy='$ip_proxy' moteur='$ip_moteur'"; fail=1
  fi
  resolu=$(docker exec engine-bench-backend-surch getent hosts elasticsearch 2>/dev/null | awk '{print $1}')
  if [ -n "$ip_backend" ] && [ "$resolu" = "$ip_backend" ]; then
    say "  ok   backend-surch résout elasticsearch -> proxy $ip_backend"
  else
    say "  ECHEC alias elasticsearch côté surch : résolu='$resolu' proxy='$ip_backend'"; fail=1
  fi

  local sante
  for pair in "es:$ES_PROXY" "surch:$SURCH_PROXY"; do
    label="${pair%%:*}"
    url="${pair#*:}"
    sante=$(curl -sS -o /dev/null -w '%{http_code}' "$url$PROXY_PREFIX/health" 2>/dev/null || echo 000)
    if [ "$sante" = "200" ]; then
      say "  ok   proxy $label enregistreur joignable ($url)"
    else
      say "  ECHEC proxy $label : $url$PROXY_PREFIX/health -> $sante"; fail=1
    fi
  done

  # Le backend doit servir l'index (revue point 3) : recherche positive par
  # l'API, total > 0, bande passante du proxy et journaux sans erreur moteur.
  proxy_reset "$ES_PROXY"
  proxy_reset "$SURCH_PROXY"
  verifier_recherche_positive || fail=1

  local stats_es stats_surch
  stats_es=$(proxy_stats "$ES_PROXY")
  stats_surch=$(proxy_stats "$SURCH_PROXY")
  local echange_es echange_surch cinq_es cinq_surch
  echange_es=$(printf '%s' "$stats_es" | jq -r '.totals.exchanges // 0')
  echange_surch=$(printf '%s' "$stats_surch" | jq -r '.totals.exchanges // 0')
  cinq_es=$(printf '%s' "$stats_es" | jq -r '.totals.fiveXX // 0')
  cinq_surch=$(printf '%s' "$stats_surch" | jq -r '.totals.fiveXX // 0')
  if [ "${echange_es:-0}" -ge 1 ] && [ "${echange_surch:-0}" -ge 1 ] && [ "${cinq_es:-1}" -eq 0 ] && [ "${cinq_surch:-1}" -eq 0 ]; then
    say "  ok   proxys traversés par la recherche positive (ES $echange_es échanges, surch $echange_surch, 0 5xx)"
  else
    say "  ECHEC proxy : échanges ES=$echange_es surch=$echange_surch, 5xx ES=$cinq_es surch=$cinq_surch"; fail=1
  fi

  local depuis_recherche
  depuis_recherche=$(cat "$BENCH_CACHE/depuis-recherche" 2>/dev/null || true)
  verifier_journaux "$depuis_recherche" || fail=1

  local ce cs
  ce=$(count_of "$ES_URL")
  cs=$(count_of "$SURCH_URL")
  if [ "$ce" = "$EXPECTED_COUNT" ] && [ "$cs" = "$EXPECTED_COUNT" ]; then
    say "  ok   /deces/_count = $EXPECTED_COUNT sur les deux moteurs"
  else
    say "  ECHEC /deces/_count : ES=$ce surch=$cs (attendu $EXPECTED_COUNT, lancer ./stack.sh oracle)"; fail=1
  fi

  if [ "$fail" -eq 0 ]; then
    say ""
    say "Lot 1 : critères mécaniques OK (reste la sortie de ./stack.sh oracle)."
  else
    say ""
    die "au moins un critère du lot 1 échoue"
  fi
}

cmd_oracle() {
  ensure_env
  [ -x "$ORACLE" ] || die "oracle absent : $ORACLE (./stack.sh build-surch)"
  [ -f "$SLICE" ] || die "tranche absente : $SLICE"
  [ -f "$MAPPING" ] || die "mapping absent : $MAPPING"
  [ -f "$REPLAY" ] || die "rejeu absent : $REPLAY"
  local out="${1:-$OUT/oracle-10k.json}"
  # Un rapport d'un passage précédent ne doit jamais être lu à la place de
  # celui-ci : l'oracle peut échouer avant d'écrire.
  rm -f "$out"
  step "oracle b1_oracle --strict-hits (bootstrap des deux moteurs inclus)"
  say "  mapping $MAPPING"
  say "  tranche $SLICE"
  say "  rejeu   $REPLAY"
  say "  sortie  $out"
  local rc=0
  "$ORACLE" \
    --url-es "$ES_URL" \
    --url-surch "$SURCH_URL" \
    --strict-hits \
    --mapping "$MAPPING" \
    --slice "$SLICE" \
    --replay "$REPLAY" \
    --out "$out" || rc=$?
  step "résultat"
  if [ -f "$out" ]; then
    node -e '
      const fs = require("fs");
      const p = process.argv[1];
      const r = JSON.parse(fs.readFileSync(p, "utf8"));
      const executed = r.total_requests - r.skipped_count;
      console.log(`  schéma           ${r.schema}`);
      console.log(`  requêtes         ${executed}/${r.total_requests} exécutées (${r.skipped_count} ignorées)`);
      console.log(`  divergences      ${r.divergence_count}`);
      for (const d of r.divergences.slice(0, 10)) {
        console.log(`    - ${d.request_name} [${d.axis}] surch=${JSON.stringify(d.surch_value)} es=${JSON.stringify(d.es_value)}`);
      }
      if (r.divergence_count > 10) console.log(`    … ${r.divergence_count - 10} autres dans ${p}`);
      // Barrière du lot 1 (revue point 4) : 17 requêtes exigées, aucune
      // ignorée (les entrées ignorées et KNOWN_PARTIAL_NAMES sont hors compte,
      // b1_oracle.rs:106,886-898), aucune divergence.
      const barrieres = [];
      if (r.total_requests !== 17) barrieres.push(`total_requests=${r.total_requests} (attendu 17)`);
      if (r.skipped_count !== 0) barrieres.push(`skipped_count=${r.skipped_count} (attendu 0)`);
      if (r.divergence_count !== 0) barrieres.push(`divergence_count=${r.divergence_count} (attendu 0)`);
      if (barrieres.length) console.log(`  ECHEC barrière  ${barrieres.join(" ; ")}`);
      else console.log("  barrière        ok (17/17, 0 ignorée, 0 divergence)");
      process.exit(barrieres.length === 0 ? 0 : 1);
    ' "$out" || rc=$?
  else
    say "  rapport absent : $out (l'oracle a échoué avant de l'écrire)"
    rc=1
  fi
  [ "$rc" -eq 0 ] || die "oracle en échec (rc=$rc) — rapport : $out"
  cmd_counts
  # `deces` doit rester un index concret : sans --skip-bootstrap, l'oracle le
  # supprime puis le recrée et charge la tranche (b1_oracle.rs:458-566).
  local fail_index=0
  index_concret "$ES_URL" || fail_index=1
  index_concret "$SURCH_URL" || fail_index=1
  [ "$fail_index" -eq 0 ] || die "deces n'est pas un index concret sur les deux moteurs"
  say ""
  say "Oracle vert : $out"
}

# Barrières du proxy enregistreur (revue point 5) : 5xx=0, retries=0, même DSL.
cmd_proxy() {
  ensure_env
  local action="${1:-report}"
  if [ "$action" = "reset" ]; then
    proxy_reset "$ES_PROXY"
    proxy_reset "$SURCH_PROXY"
    say "relevés proxy remis à zéro"
    return 0
  fi
  local dir="$OUT/proxy"
  mkdir -p "$dir"
  proxy_stats "$ES_PROXY" > "$dir/stats-es.json"
  proxy_stats "$SURCH_PROXY" > "$dir/stats-surch.json"
  [ -s "$dir/stats-es.json" ] || die "relevé proxy ES vide ($ES_PROXY$PROXY_PREFIX/stats)"
  [ -s "$dir/stats-surch.json" ] || die "relevé proxy surch vide ($SURCH_PROXY$PROXY_PREFIX/stats)"
  step "barrières du proxy enregistreur"
  # `stack.sh proxy report [min-échanges] [passages-es] [passages-surch]` : le
  # rejeu `--local` passe deux fois le catalogue sur ES et une fois sur surch,
  # les effectifs sont donc ramenés au nombre de passages.
  node "$B/proxy-report.mjs" \
    --es "$dir/stats-es.json" \
    --surch "$dir/stats-surch.json" \
    --min-exchanges "${2:-1}" \
    --passes-es "${3:-1}" \
    --passes-surch "${4:-1}" \
    --out "$OUT/proxy-report.json"
}

cmd_search() {
  ensure_env
  step "recherche positive par le backend"
  verifier_recherche_positive || die "au moins une pile ne sert pas l'index"
}

# Rejeu API du lot 4, avec contrôle des journaux backend.
cmd_replay() {
  ensure_env
  local args=(--local --out "$OUT/api-10k")
  [ "${1:-}" = "--smoke" ] && args+=(--smoke)
  [ -n "${1:-}" ] && [ "${1:-}" != "--smoke" ] && args+=(--profil "$1")
  mkdir -p "$OUT/api-10k"
  node "$B/replay.mjs" "${args[@]}" \
    --docker-logs engine-bench-backend-es \
    --docker-logs engine-bench-backend-surch
}

cmd_logs() { ensure_env; "${COMPOSE[@]}" logs --no-color --tail "${2:-200}" ${1:+"$1"}; }
cmd_down() { ensure_env; "${COMPOSE[@]}" down --remove-orphans; }
cmd_reset() { ensure_env; "${COMPOSE[@]}" down --remove-orphans --volumes; say "volumes du projet supprimés"; }

# --- piles backend externes (campaign/compose.ext.yml, B8) -----------------
# Un backend complet (init, redis, smtp-sink, proxy, deces-backend) branché sur
# un moteur que quelqu'un d'autre a lancé — run-b.sh le fait avec `docker run`
# sur `bench-net`. La pile ne crée donc jamais de moteur : elle le rejoint par
# son nom de conteneur, et c'est le proxy qui porte l'alias `elasticsearch`
# attendu par deces-backend.
EXT_COMPOSE="$B/campaign/compose.ext.yml"
EXT_STATE_DIR="${EXT_STATE_DIR:-$BENCH_CACHE/campaign-v1}"

# Le port d'API est celui du plan : 18080 (es) et 18081 (surch). Il valide le
# côté au passage.
ext_side_port() {
  case "$1" in
    es)    printf '%s\n' "$BENCH_ES_API_PORT" ;;
    surch) printf '%s\n' "$BENCH_SURCH_API_PORT" ;;
    *)     die "côté inconnu : $1 (attendu es|surch)" ;;
  esac
}

# Toute la configuration de la pile passe par l'environnement : les fichiers
# montés sont des chemins absolus (un chemin relatif dépendrait du répertoire
# de lancement), et EXT_SIDE/EXT_API_PORT sont posés ici pour que `up` et
# `down` lisent exactement le même projet.
ext_compose() {
  local -a overlay=()
  if [[ ${BENCH_PROFILE:-} == reframe ]]; then
    overlay=(-f "$B/campaign/compose.reframe.yml")
    export REFRAME_MODULES="$B/campaign"
    if [[ $2 == up ]]; then
      [[ $EXT_ENGINE == "bench-$1" && $EXT_INDEX == deces ]] || die "invalid upstream"
      for dir in backend redis; do
        device=$(findmnt -n -o SOURCE -T "${REFRAME_CRYPT:?}/$dir") || die "missing mount"
        [[ $(lsblk -ndo TYPE "${device%%\[*}") == crypt ]] || die "encrypted scratch required"
      done
    fi
  fi
  local side="$1"
  shift
  EXT_SIDE="$side" EXT_API_PORT="$(ext_side_port "$side")" \
  BENCH_EXT_PROXY_SRC="$B/proxy.mjs" \
  BENCH_EXT_SMTP_SRC="$B/smtp-sink.mjs" \
  docker compose --project-name "engine-bench-ext-$side" \
    --project-directory "$B/campaign" \
    --env-file "$B/.env" \
    -f "$EXT_COMPOSE" "${overlay[@]}" "$@"
}

cmd_ext_up() {
  local side="${1:-}" moteur="${2:-}" reseau="${3:-}" index="${4:-deces}"
  if [ -z "$side" ] || [ -z "$moteur" ] || [ -z "$reseau" ]; then
    die "usage : ext-up <es|surch> <conteneur-moteur> <réseau> [index]"
  fi
  ext_side_port "$side" >/dev/null
  ensure_env
  [ -f "$EXT_COMPOSE" ] || die "compose externe absent : $EXT_COMPOSE"
  # Échouer ici plutôt que de laisser le proxy répondre 502 en boucle.
  docker network inspect "$reseau" >/dev/null 2>&1 || die "réseau docker absent : $reseau (le moteur doit y tourner)"
  docker inspect "$moteur" >/dev/null 2>&1 || die "conteneur moteur absent : $moteur"
  docker inspect --format '{{.State.Running}}' "$moteur" | grep -qx true \
    || die "conteneur moteur arrêté : $moteur"
  mkdir -p "$EXT_STATE_DIR"
  chmod 700 "$EXT_STATE_DIR"
  if [[ ${BENCH_PROFILE:-} == reframe ]]; then
    [[ $(docker network inspect --format '{{range .Containers}}{{println .Name}}{{end}}' "$reseau") == "$moteur" ]] || die "engine isolation"
    export REFRAME_PORT=9443
    if [[ $side == surch ]]; then export REFRAME_PORT=9444; fi
    [[ ${REFRAME_INDEX:?} =~ ^deces-[a-z0-9-]+$ ]] || die "concrete index required"
    : "${REFRAME_CRYPT:?}" "${REFRAME_TLS:?}" "${REFRAME_RUN:?}"
  fi
  # État non secret, relu par ext-down : sans lui, `down` ne saurait plus quel
  # réseau externe déclarer (compose analyse le fichier avant d'arrêter).
  ( umask 077
    cat > "$EXT_STATE_DIR/ext-$side.env" <<EXTE
export EXT_SIDE="$side"
export EXT_ENGINE="$moteur"
export EXT_NETWORK="$reseau"
export EXT_INDEX="$index"
export EXT_API_PORT="$(ext_side_port "$side")"
EXTE
    if [[ ${BENCH_PROFILE:-} == reframe ]]; then
      for key in BENCH_PROFILE REFRAME_CRYPT REFRAME_RUN REFRAME_TLS REFRAME_PORT REFRAME_INDEX; do
        printf 'export %s=%q\n' "$key" "${!key}"
      done >> "$EXT_STATE_DIR/ext-$side.env"
    fi
  )
  export EXT_ENGINE="$moteur" EXT_NETWORK="$reseau" EXT_INDEX="$index"
  step "pile backend externe $side : moteur $moteur ($reseau), index $index"
  ext_compose "$side" up -d --remove-orphans
  wait_ready "http://127.0.0.1:$(ext_side_port "$side")" "ext-$side" 240
  if [[ ${BENCH_PROFILE:-} == reframe ]]; then
    "${REFRAME_NODE:-/usr/bin/node}" "$B/campaign/serving.mjs" --live "$side" || die "stack admission"
  fi
}

cmd_ext_down() {
  local side="${1:-}"
  [ -n "$side" ] || die "usage : ext-down <es|surch>"
  ext_side_port "$side" >/dev/null
  ensure_env
  local etat="$EXT_STATE_DIR/ext-$side.env"
  [ -f "$etat" ] || die "état absent : $etat (ext-up n'a pas été lancé depuis ce cache)"
  # shellcheck disable=SC1090
  . "$etat"
  export EXT_SIDE EXT_ENGINE EXT_NETWORK EXT_INDEX EXT_API_PORT
  step "arrêt de la pile backend externe $side (volumes compris)"
  ext_compose "$side" down --remove-orphans --volumes
  rm -f "$etat"
  # La barrière du plan : après ext-down, plus aucun conteneur ni volume du
  # projet. Un `down` partiel laisserait le backend d'une phase précédente
  # joignable, donc un moteur mesuré par deux clients.
  local restants volumes
  restants=$(docker ps -a --filter "label=com.docker.compose.project=engine-bench-ext-$side" --format '{{.Names}}')
  [ -z "$restants" ] || die "conteneurs restants dans engine-bench-ext-$side : $restants"
  volumes=$(docker volume ls --filter "label=com.docker.compose.project=engine-bench-ext-$side" --format '{{.Name}}')
  [ -z "$volumes" ] || die "volumes restants dans engine-bench-ext-$side : $volumes"
  say "ok : aucun conteneur, aucun volume du projet engine-bench-ext-$side"
}

usage() {
  sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'
}

cmd="${1:-up}"
shift || true
case "$cmd" in
  up)            cmd_up "${1:-}" ;;
  verify)        cmd_verify ;;
  oracle)        cmd_oracle "${1:-}" ;;
  proxy)         cmd_proxy "${1:-}" "${2:-}" "${3:-}" "${4:-}" ;;
  search)        cmd_search ;;
  replay)        cmd_replay "${1:-}" ;;
  status)        ensure_env; cmd_status ;;
  counts)        ensure_env; cmd_counts ;;
  engines)       ensure_env; cmd_engines ;;
  build)         ensure_env; build_backend; build_surch ;;
  build-backend) ensure_env; build_backend ;;
  build-surch)   ensure_env; build_surch ;;
  logs)          cmd_logs "${1:-}" "${2:-}" ;;
  ext-up)        cmd_ext_up "${1:-}" "${2:-}" "${3:-}" "${4:-}" ;;
  ext-down)      cmd_ext_down "${1:-}" ;;
  down)          cmd_down ;;
  reset)         cmd_reset ;;
  env)           ensure_env; say "environnement partagé écrit dans $BENCH_CACHE/bench.env" ;;
  -h|--help|help) usage ;;
  *)             usage; die "sous-commande inconnue : $cmd" ;;
esac
