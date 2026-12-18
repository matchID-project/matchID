#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit
export LC_ALL=C

usage() {
  cat >&2 <<'EOF'
Usage:
  data-version.sh validate FILE.gz
  data-version.sh local [--strict-dir] --input-dir DIR --files-pattern REGEX --opp-pattern REGEX
  data-version.sh catalog --death-catalog FILE --opp-catalog FILE --opp-dir DIR
EOF
  exit 1
}

validate_opposition_file() {
  local filepath="$1"
  if [ ! -f "$filepath" ] || [ -L "$filepath" ] || [ ! -r "$filepath" ] || [ ! -s "$filepath" ]; then
    printf 'Missing or empty opposition register: %s\n' "$filepath" >&2
    exit 1
  fi
  if ! gzip -t "$filepath" 2>/dev/null; then
    printf 'Unreadable or corrupt gzip opposition register: %s\n' "$filepath" >&2
    exit 1
  fi
  # Read the entire stream as ';'-separated CSV, the way the recipe reads it
  # (pandas, sep ';', double-quote quoting, blank lines skipped):
  # - CRLF endings and blank or whitespace-only lines (including trailing
  #   ones) are ignored.
  # - A double-quoted field may contain ';', doubled quotes and line breaks.
  #   An unterminated quote at end of file means a truncated record.
  # - The header may grow new columns as long as the three required ones are
  #   present. Every record must have exactly the header's field count: a
  #   wider record is a column shift that the recipe cannot read, and a
  #   narrower one is a truncated row. Both are rejected rather than guessed.
  # - A header alone, without any record, is rejected.
  if ! gzip -dc "$filepath" | awk '
    function fields(s,    i, c, n) {
      n = 1
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (c == "\"") inq = !inq
        else if (c == ";" && !inq) n++
      }
      return n
    }
    {
      sub(/\r$/, "")
      if (pending == "" && $0 ~ /^[[:space:]]*$/) next
      record = (pending == "") ? $0 : pending "\n" $0
      inq = 0
      n = fields(record)
      if (inq) { pending = record; next }
      pending = ""
      if (!header_seen) {
        header_seen = 1
        if (!index(record, "Code du lieu de décès") || !index(record, "Date de décès") ||
            !index(record, "Numéro d\047acte de décès")) invalid = 1
        columns = n
        next
      }
      records++
      if (n != columns || record !~ /[[:alnum:]]/) invalid = 1
    }
    END { exit (invalid || pending != "" || records < 1) }
  '; then
    printf 'Invalid opposition register CSV in %s\n' "$filepath" >&2
    exit 1
  fi
}

compute_hash_from_arrays() {
  local opp_dir="$1"
  shift
  local -a death_files=()
  local -a opp_files=()
  local reading_opp=false
  local item
  for item in "$@"; do
    if [ "$item" = "--" ]; then
      reading_opp=true
      continue
    fi
    if [ "$reading_opp" = false ]; then
      death_files+=("$item")
    else
      opp_files+=("$item")
    fi
  done

  if [ "${#death_files[@]}" -eq 0 ]; then
    printf 'No death data files found\n' >&2
    exit 1
  fi
  if [ "${#opp_files[@]}" -eq 0 ]; then
    printf 'No RGPD opposition register files found\n' >&2
    exit 1
  fi

  local overlap
  overlap=$(comm -12 <(printf '%s\n' "${death_files[@]}" | sort -u) <(printf '%s\n' "${opp_files[@]}" | sort -u) || true)
  if [ -n "$overlap" ]; then
    printf 'Input matched both death and opposition patterns: %s\n' "$overlap" >&2
    exit 1
  fi

  local sorted_deaths_str sorted_opps_str
  sorted_deaths_str=$(printf '%s\n' "${death_files[@]}" | LC_ALL=C sort)
  sorted_opps_str=$(printf '%s\n' "${opp_files[@]}" | LC_ALL=C sort)

  local -a opp_entries=()
  local opp_file file_sha1
  while IFS= read -r opp_file; do
    [ -n "$opp_file" ] || continue
    validate_opposition_file "$opp_dir/$opp_file"
    # Ignore gzip metadata while retaining changes to any byte of the register.
    file_sha1=$(gzip -dc "$opp_dir/$opp_file" | sha1sum | awk '{print $1}')
    if [[ ! "$file_sha1" =~ ^[0-9a-f]{40}$ ]]; then
      printf 'Failed to hash opposition register: %s\n' "$opp_dir/$opp_file" >&2
      exit 1
    fi
    opp_entries+=("$file_sha1  $opp_file")
  done <<<"$sorted_opps_str"

  local full_hash
  full_hash=$(
    {
      printf '%s\n' "$sorted_deaths_str"
      printf '%s\n' "${opp_entries[@]}"
    } | sha1sum | awk '{print $1}'
  )
  if [[ ! "$full_hash" =~ ^[0-9a-f]{40}$ ]]; then
    printf 'Failed to compute data version hash\n' >&2
    exit 1
  fi
  printf '%.8s\n' "$full_hash"
}

mode="${1:-}"
[ -n "$mode" ] || usage
shift

case "$mode" in
  validate)
    [[ $# == 1 ]] || usage
    validate_opposition_file "$1"
    ;;
  local)
    strict_dir=false
    input_dir=""
    files_pattern=""
    opp_pattern=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --strict-dir) strict_dir=true; shift ;;
        --input-dir) input_dir="${2:-}"; shift 2 ;;
        --files-pattern) files_pattern="${2:-}"; shift 2 ;;
        --opp-pattern) opp_pattern="${2:-}"; shift 2 ;;
        *) usage ;;
      esac
    done
    [ -n "$input_dir" ] && [ -n "$files_pattern" ] && [ -n "$opp_pattern" ] || usage
    if [ ! -d "$input_dir" ]; then
      printf 'Missing input directory: %s\n' "$input_dir" >&2
      exit 1
    fi
    if [ "$strict_dir" = true ]; then
      unexpected=$(find "$input_dir" -mindepth 1 -maxdepth 1 ! -type f -print -quit)
      if [ -n "$unexpected" ]; then
        printf 'Unexpected snapshot input: %s\n' "$unexpected" >&2
        exit 1
      fi
    fi

    death_files=()
    opp_files=()
    while IFS= read -r -d '' path; do
      name=$(basename "$path")
      matched=false
      if grep -Eq "^(${files_pattern})$" <<<"$name"; then
        death_files+=("$name")
        matched=true
      fi
      if grep -Eq "^(${opp_pattern})$" <<<"$name"; then
        opp_files+=("$name")
        matched=true
      fi
      if [ "$strict_dir" = true ] && [ "$matched" = false ]; then
        printf 'Unexpected staged file: %s\n' "$name" >&2
        exit 1
      fi
    done < <(find "$input_dir" -mindepth 1 -maxdepth 1 -type f -print0 | LC_ALL=C sort -z)

    compute_hash_from_arrays "$input_dir" "${death_files[@]}" "--" "${opp_files[@]}"
    ;;

  catalog)
    death_catalog=""
    opp_catalog=""
    opp_dir=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --death-catalog) death_catalog="${2:-}"; shift 2 ;;
        --opp-catalog) opp_catalog="${2:-}"; shift 2 ;;
        --opp-dir) opp_dir="${2:-}"; shift 2 ;;
        *) usage ;;
      esac
    done
    [ -n "$death_catalog" ] && [ -n "$opp_catalog" ] && [ -n "$opp_dir" ] || usage
    [ -d "$opp_dir" ] || { printf 'Missing opposition directory: %s\n' "$opp_dir" >&2; exit 1; }
    [ -f "$death_catalog" ] && [ -r "$death_catalog" ] || { printf 'Missing or unreadable death catalog: %s\n' "$death_catalog" >&2; exit 1; }
    [ -f "$opp_catalog" ] && [ -r "$opp_catalog" ] || { printf 'Missing or unreadable opposition catalog: %s\n' "$opp_catalog" >&2; exit 1; }

    mapfile -t death_files < <({ grep -v '^[[:space:]]*$' "$death_catalog" || [ $? -eq 1 ]; })
    mapfile -t opp_files < <({ grep -v '^[[:space:]]*$' "$opp_catalog" || [ $? -eq 1 ]; })

    compute_hash_from_arrays "$opp_dir" "${death_files[@]}" "--" "${opp_files[@]}"
    ;;

  *)
    usage
    ;;
esac
