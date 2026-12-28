#!/usr/bin/env bash
# From the worktree root. Only the archived backend's JS and reference CSV
# are extracted. Neither the application server nor any engine is started.
set -euo pipefail
umask 077
export LC_ALL=C
B=$(cd -- "$(dirname -- "$0")" && pwd -P)
. "$B/pair-config.sh"
pair_workstation_guard 51000000000
stage=$(cd -- "${1:?supply the original paired stage}" && pwd -P)
base=$(cd "$B/../../../tmp" && pwd -P)
[[ $base == /home/*/tmp ]] || pair_error 'use the worktree scratch directory'
work=$(mktemp -d "$base/csv-check.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
export TMPDIR=$work TEMP=$work TMP=$work
cd "$work"
api=$stage/inputs/images/matchid_deces-backend_engine-bench-ref10k.tar
prep=$stage/inputs/images/matchid_matchid-backend_0.4.0-300ef7.tar
verify() {
  echo "$1  $2" | nice -n 18 sha256sum -c --status || pair_error 'offline dependency checksum mismatch'
}
verify 5868f9f271966f4270fa476e6f3ebba2e143b5b34f93f0fe024f62bd160ac051 "$api"
verify c93540572c9339c59cf2cf1a237836627e128cd8a6c18b6c2d501671fb0ef294 "$prep"
(cd "$stage/input" && sha256sum --strict --status -c "$B/rehearsal-input.sha256") ||
  pair_error 'wrong sample input'
for file in {u100-plan,contracts,link-client,reframe}.mjs criteres.json rehearsal-input.sha256 ../profil.mjs \
  ../../deces-dataprep/projects/deces-dataprep/{datasets/{deces_src,oppositions_rgpd,deces_index},recipes/deces_dataprep}.yml; do
  cmp -s "$B/$file" "$stage/packages/engine-bench/campaign/$file" ||
    pair_error 'the staged plan, materializer or uploader differs'
done
extract() {
  local layer
  layer=$(tar -xOf "$1" manifest.json | jq -er ".[0].Layers[$2]")
  nice -n 18 tar -xOf "$1" "$layer" | nice -n 18 tar -xzf - --no-same-owner "$3"
}
extract "$api" 8 app/node_modules
extract "$api" 10 app/dist
extract "$prep" 11 matchID/referential_data/2017_communes_fr_com_code.csv
# Cached BLAKE3 implementation for the pinned dataprep UID format.
nice -n 18 npm pack --offline --ignore-scripts --silent \
  https://registry.npmjs.org/@noble/hashes/-/hashes-1.8.0.tgz >/dev/null ||
  pair_error 'need the cached @noble/hashes 1.8.0 tarball'
verify e8a765d92c04faaccba8776411c5038cb195f812ee629fce07e1d2e6aec80ea0 noble-hashes-1.8.0.tgz
tar -xzf noble-hashes-1.8.0.tgz --no-same-owner package
pair_workstation_guard 50500000000
nice -n 18 node --max-old-space-size=320 "$B/csv-offline.mjs" "$stage" "$work"
