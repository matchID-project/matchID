#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
validator="$here/../data-version.sh"
work=$(mktemp -d "$here/.work-validator.XXXXXX")
trap 'rm -rf "$work"' EXIT
header="Code du lieu de décès;Date de décès;Numéro d'acte de décès"

check() {
  local expected=$1 label=$2 body=$3
  printf '%b' "$body" | gzip -n > "$work/register.csv.gz"
  if bash "$validator" validate "$work/register.csv.gz" 2>/dev/null; then actual=pass; else actual=fail; fi
  [[ $actual == "$expected" ]] || { echo "FAIL: $label expected $expected, got $actual" >&2; exit 1; }
}

check pass 'plain register' "$header\nA;B;C\nD;E;F\n"
check pass 'no final newline' "$header\nA;B;C"
check pass 'CRLF endings' "$header\r\nA;B;C\r\n"
check pass 'trailing blank line' "$header\nA;B;C\n\n"
check pass 'trailing CRLF blank lines' "$header\r\nA;B;C\r\n\r\n \r\n"
check pass 'quoted field with separator' "$header\n\"A;1\";B;C\n"
check pass 'quoted field with doubled quote and line break' "$header\n\"A \"\"x\"\"\nnext\";B;C\n"
check pass 'quoted header' "\"Code du lieu de décès\";\"Date de décès\";\"Numéro d'acte de décès\"\nA;B;C\n"
check pass 'additional header column' "$header;Extra\nA;B;C;D\n"
check fail 'wider record than header' "$header\nA;B;C;D\n"
check fail 'truncated record' "$header\nA;B;C\nD;E\n"
check fail 'unterminated quote' "$header\nA;B;\"C\n"
check fail 'header only' "$header\n"
check fail 'header and blank lines only' "$header\n\n\r\n"
check fail 'missing required column' "Code du lieu de décès;Date de décès;Autre\nA;B;C\n"
check fail 'record without content' "$header\n;;\n"
printf 'not gzip' > "$work/register.csv.gz"
if bash "$validator" validate "$work/register.csv.gz" 2>/dev/null; then echo 'FAIL: corrupt gzip accepted' >&2; exit 1; fi
echo 'Opposition validator accepts blank lines, CRLF and quoted fields, and rejects shifted or truncated records'
