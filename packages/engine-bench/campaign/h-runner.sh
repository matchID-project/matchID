# Sourced by run-g.sh for Run H.
H_EXTRA_BODIES_FILE=${H_EXTRA_BODIES_FILE:-$IN/private/realq/h-extra-bodies.ndjson}
H_EXTRA_BUDGET_S=${H_EXTRA_BUDGET_S:-930}
H_REQUEST_TIMEOUT_MS=${H_REQUEST_TIMEOUT_MS:-30000}
H_THROUGHPUT_MS=${H_THROUGHPUT_MS:-45000}
H_PRIVATE_DIR=
H_PREFIX=${H_PREFIX:-${G_ROLE:-h}}

for h_setting in H_EXTRA_BUDGET_S H_REQUEST_TIMEOUT_MS H_THROUGHPUT_MS; do
  [[ "${!h_setting}" =~ ^[1-9][0-9]{0,8}$ ]] || die "$h_setting must be a positive integer"
done
unset h_setting

h_plan() {
  log "DRY P1-$1: ES-reference parity, msearch batches of 50, closed-loop clients 1/4/8/16 for ${H_THROUGHPUT_MS}ms each (combined ceiling ${H_EXTRA_BUDGET_S}s)"
}

h_init() {
  local canonical_inputs
  canonical_inputs=$(realpath -- "$OUT")
  local private_path
  for private_path in "$RUN" "$H_EXTRA_BODIES_FILE"; do
    private_path=$(realpath -- "$private_path") || die "Run H private path missing"
    [[ "$private_path" != "$canonical_inputs" && "$private_path" != "$canonical_inputs/"* ]] \
      || die "Run H private paths must be outside results"
  done
  H_EXPECTED=$(node "$G_DIR/h-legs.mjs" check "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE") || die "Run H private sample invalid"
  [ "$H_EXPECTED" = 292 ] || die "Run H requires 88 G, 200 nested and 4 fuzzy positions"
  H_PRIVATE_DIR=
H_PREFIX=${H_PREFIX:-${G_ROLE:-h}}$(mktemp -d "$RUN/h-parity.XXXXXX")
  node "$G_DIR/h-legs.mjs" key "$H_PRIVATE_DIR"
  : > "$OUT/${H_PREFIX}-msearch.jsonl"
}

h_measure() {
  local engine=$1 url=$2 cgroup=$3 run_deadline=$4 remaining
  phase "supplemental-P1-$engine"
  remaining=$(( run_deadline - $(now_ms) ))
  if [ "$remaining" -gt "$(( H_EXTRA_BUDGET_S * 1000 ))" ]; then remaining=$(( H_EXTRA_BUDGET_S * 1000 )); fi
  [ "$remaining" -gt 0 ] || return 1
  timeout "$(( (remaining + 999) / 1000 + 2 ))" node "$G_DIR/h-legs.mjs" measure \
    "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" "$OUT" "$H_PRIVATE_DIR" "$engine" "$url" "$INDEX" "$cgroup" \
    "$remaining" "$H_REQUEST_TIMEOUT_MS" "$H_THROUGHPUT_MS" "$H_PREFIX"
}

h_finish() {
  local parity_out=$OUT/h-parity.json
  if [ "$H_PREFIX" != h ]; then parity_out=$OUT/${H_PREFIX}-strict-parity.json; fi
  node "$G_DIR/h-legs.mjs" summary "$H_PRIVATE_DIR" "$parity_out" || G_MARKER=PARTIAL
  h_clean
}

h_clean() {
  if [ -n "$H_PRIVATE_DIR" ]; then
    rm -f -- "$H_PRIVATE_DIR/parity.key" "$H_PRIVATE_DIR/parity-es.json" "$H_PRIVATE_DIR/parity-surch.json"
    rmdir -- "$H_PRIVATE_DIR"
    H_PRIVATE_DIR=
H_PREFIX=${H_PREFIX:-${G_ROLE:-h}}
  fi
}
