#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "$here/.work-restore.XXXXXX")
trap 'rm -rf "$work"' EXIT
cp "$here/../../deces-infra/Makefile" "$work"
cd "$work"
cat > docker <<'EOF'
#!/usr/bin/env bash
echo "$*" > request
printf '%s\r\n%s' "$BODY" "$STATUS"
exit "$TRANSPORT"
EOF
chmod +x docker
export PATH="$work:$PATH" ES_BACKUP_NAME=esdata_12345678_87654321
check() {
  local result=success
  touch "$marker"
  BODY=$3 STATUS=$2 TRANSPORT=${4:-0} make -s -o elasticsearch-repository-config "$target" >log 2>&1 || result=failure
  [[ $result == "$1" ]] || { cat log; exit 1; }
  if [[ $result == success ]]; then [[ -f $marker ]]; else [[ ! -e $marker ]]; fi
  ! grep -Eq 'private|blob|reason|secret' log || exit 1
  grep -Fq "/$ES_BACKUP_NAME/_restore$suffix" request
}
complete='{"snapshot":{"indices":["deces"],"shards":{"total":2,"successful":2,"failed":0}}}'
for target in elasticsearch-restore elasticsearch-restore-async; do
  marker=elasticsearch-restore suffix='?wait_for_completion=true' accepted=failure
  if [[ $target == *async ]]; then
    marker=elasticsearch-repository-restore suffix='' accepted=success
  fi
  check success 200 "$complete"
  check "$accepted" 202 '{"accepted":true}'
  check failure 200 '{"accepted":true,"snapshot":{"indices":["deces"],"shards":{"total":2,"successful":1,"failed":1}}}'
  check failure 200 '{"snapshot":{"indices":["deces"],"shards":{"total":0,"successful":0,"failed":0}}}'
  check failure 200 "${complete/deces/other}"
  check failure 200 '{}'
  check failure 200 "$complete" 18
  check failure 302 "$complete"
  check failure 502 'private'
  check failure 403 '{"error":{"type":"private\nblob","reason":"secret"}}'
  check failure 500 '{"error":{"type":"snapshot_restore_exception","reason":"blob/123","caused_by":{"reason":"private"}}}'
  grep -Fxq snapshot_restore_exception log
  grep -Fq 'HTTP 500' log
  echo "$target checked response, retry marker and private diagnostics"
done
