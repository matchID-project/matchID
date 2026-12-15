#!/usr/bin/env bash
# oracle-build.sh — bâtit `b1_oracle` patché R9 et son attestation (L0, plan §2).
#
# Revue R9 : `b1_oracle` porte `SEARCH_TIMEOUT = 5 s` en dur et abandonne tout le
# rapport au premier dépassement. Le binaire livré est donc bâti depuis un
# `git archive` du commit du harnais surch (jamais dans ~/src/surch, qui reste en
# lecture seule), avec ce délai porté à `ORACLE_SEARCH_TIMEOUT_S` (120 s par
# défaut). L'attestation `b1_oracle.patch.json` (schéma bench.oracle-patch.v1 :
# délai, empreinte du binaire, commit source, empreinte du fichier patché) est
# écrite à côté du binaire ; `bundle.sh` l'embarque, `run-b.sh`
# (`oracle_attestation`) la vérifie avant de lancer l'oracle.
#
#   ./oracle-build.sh            → $BENCH_CACHE/cargo/release/b1_oracle (+ .patch.json)
#   ./oracle-build.sh --patch-only <dossier source>   applique le patch seul (recette)
#
# Rien sous /tmp : sources dans $BENCH_CACHE/campaign-v1/oracle-src, cible cargo
# dans $BENCH_CACHE/cargo. Pas de Python, aucune dépendance npm.
set -euo pipefail

B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
SURCH_SRC=${SURCH_SRC:-$HOME/src/surch}
SURCH_HARNESS_COMMIT=${SURCH_HARNESS_COMMIT:-d209516bf63a5aee64b46b669856eecbe0767596}
ORACLE_SEARCH_TIMEOUT_S=${ORACLE_SEARCH_TIMEOUT_S:-120}
REL=crates/surch-demo/src/bin/b1_oracle.rs

log() { printf '[oracle-build %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }

# patch_source <racine> : remplace l'unique `SEARCH_TIMEOUT … from_secs(N)`.
# Exactement une occurrence avant, exactement une ligne au délai voulu après ;
# sinon refus (un harnais qui aurait changé de forme ne doit pas passer en douce).
patch_source() {
  local root=$1 f n
  f=$root/$REL
  [ -s "$f" ] || die "source absente : $f"
  n=$(grep -cE '^const SEARCH_TIMEOUT: Duration = Duration::from_secs\([0-9]+\);$' "$f" || true)
  [ "$n" = 1 ] || die "SEARCH_TIMEOUT : $n définition(s) reconnue(s) dans $REL (attendu 1)"
  sed -i -E "s/^const SEARCH_TIMEOUT: Duration = Duration::from_secs\([0-9]+\);$/const SEARCH_TIMEOUT: Duration = Duration::from_secs(${ORACLE_SEARCH_TIMEOUT_S});/" "$f"
  grep -qxF "const SEARCH_TIMEOUT: Duration = Duration::from_secs(${ORACLE_SEARCH_TIMEOUT_S});" "$f" \
    || die "patch non appliqué dans $REL"
}

if [ "${1:-}" = "--patch-only" ]; then
  patch_source "${2:?usage : --patch-only <dossier source>}"
  log "patch appliqué : SEARCH_TIMEOUT = ${ORACLE_SEARCH_TIMEOUT_S}s"
  exit 0
fi

case "$ORACLE_SEARCH_TIMEOUT_S" in ''|*[!0-9]*) die "ORACLE_SEARCH_TIMEOUT_S non entier" ;; esac
command -v cargo >/dev/null || die "cargo absent"
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache)
fi
SRC=$BENCH_CACHE/campaign-v1/oracle-src
TARGET=${CARGO_TARGET_DIR:-$BENCH_CACHE/cargo}
[ -d "$SURCH_SRC/.git" ] || die "dépôt surch introuvable : $SURCH_SRC"
git -C "$SURCH_SRC" cat-file -e "$SURCH_HARNESS_COMMIT^{commit}" 2>/dev/null \
  || die "commit $SURCH_HARNESS_COMMIT absent de $SURCH_SRC"

rm -rf "$SRC" && mkdir -p "$SRC"
log "sources : git archive $SURCH_HARNESS_COMMIT (Cargo.toml, Cargo.lock, crates/) → $SRC"
git -C "$SURCH_SRC" archive "$SURCH_HARNESS_COMMIT" -- Cargo.toml Cargo.lock crates | tar -x -C "$SRC"
orig_sha=$(sha256sum "$SRC/$REL" | cut -d' ' -f1)
patch_source "$SRC"
patched_sha=$(sha256sum "$SRC/$REL" | cut -d' ' -f1)

log "cargo build --release --locked -p surch-demo --bin b1_oracle (CARGO_TARGET_DIR=$TARGET)"
( cd "$SRC" && CARGO_TARGET_DIR=$TARGET timeout 3600 cargo build --release --locked -p surch-demo --bin b1_oracle )
BIN=$TARGET/release/b1_oracle
[ -x "$BIN" ] || die "binaire absent : $BIN"
bin_sha=$(sha256sum "$BIN" | cut -d' ' -f1)
jq -n --arg commit "$SURCH_HARNESS_COMMIT" --arg rel "$REL" --arg orig "$orig_sha" --arg patched "$patched_sha" \
  --arg bin "$bin_sha" --argjson t "$ORACLE_SEARCH_TIMEOUT_S" --arg at "$(date -u +%FT%TZ)" \
  --arg rustc "$(rustc --version 2>/dev/null || echo unknown)" \
  '{schema:"bench.oracle-patch.v1", search_timeout_s:$t, binary_sha256:$bin,
    source:{repo:"surch", commit:$commit, file:$rel, original_sha256:$orig, patched_sha256:$patched},
    patch:("SEARCH_TIMEOUT 5 s -> " + ($t|tostring) + " s (review R9)"), built_at:$at, rustc:$rustc}' \
  > "$BIN.patch.json"
log "oracle : $BIN (sha256 $bin_sha), attestation $BIN.patch.json"
