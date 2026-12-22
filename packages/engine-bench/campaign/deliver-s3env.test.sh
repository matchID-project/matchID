#!/usr/bin/env bash
# deliver-s3env.test.sh — recette de deliver-s3env.sh, sans réseau ni sshd : ssh
# et ssh-keyscan sont factices. Le faux ssh EXÉCUTE la commande distante dans un
# arbre local ; la vérification d'empreinte utilise le vrai ssh-keygen.
set -uo pipefail
B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
if [ -z "${BENCH_CACHE:-}" ]; then
  BENCH_CACHE=$(node "$B/../chemins.mjs" --cache 2>/dev/null) || { printf 'BENCH_CACHE introuvable\n' >&2; exit 2; }
fi
W=${W:-$BENCH_CACHE/campaign-v1/test-deliver-s3env}
SCRIPT=$B/deliver-s3env.sh
RC=0
ok() { printf 'ok     %s\n' "$*"; }
fail() { printf 'ECHEC  %s\n' "$*"; RC=1; }
rm -rf "$W"; mkdir -p "$W/bin" "$W/tmp"

bash -n "$SCRIPT" && ok "bash -n deliver-s3env.sh" || fail "bash -n deliver-s3env.sh"
ssh-keygen -q -t ed25519 -N '' -C hote -f "$W/host" && ssh-keygen -q -t ed25519 -N '' -C autre -f "$W/other"
FP=$(ssh-keygen -E sha256 -lf "$W/host.pub" | awk '{print $2}')
FP_OTHER=$(ssh-keygen -E sha256 -lf "$W/other.pub" | awk '{print $2}')
SECRET=valeur-factice-a-ne-pas-afficher
( umask 077; printf 'BENCH_S3_ACCESS_KEY=cle-%s\nBENCH_S3_SECRET_KEY=%s\nBENCH_S3_BUCKET=bucket-factice\n' "$SECRET" "$SECRET" > "$W/s3.env" )

cat > "$W/bin/ssh-keyscan" <<'F'
#!/usr/bin/env bash
# Deux premiers appels : sshd pas encore là.
n=$(( $(cat "$FAKE/scans" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE/scans"
[ "$n" -ge 2 ] || exit 1
printf '# 192.0.2.1:22 SSH-2.0-factice\n192.0.2.1 %s\n' "$(cut -d' ' -f1,2 "$FAKE/../host.pub")"
F
cat > "$W/bin/ssh" <<'F'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE/ssh.log"
cmd=${@: -1}
cmd=${cmd//\/etc\/bench/$FAKE\/etc\/bench}
cmd=${cmd//\/srv\/bench/$FAKE\/srv\/bench}
cmd=${cmd//chown root:root/true}
sh -c "$cmd" | sed "s/$(id -un):$(id -gn)/root:root/"
exit "${PIPESTATUS[0]}"
F
chmod 755 "$W/bin/"*
run() { # run <cas> [options]
  local cas=$1; shift
  export FAKE=$W/$cas
  mkdir -p "$FAKE/etc" "$FAKE/srv/bench/run/steps"
  PATH="$W/bin:$PATH" TMPDIR=$W/tmp POLL_S=0.1 timeout 30 bash "$SCRIPT" --host 192.0.2.1 --key "$W/host" \
    --s3env "$W/s3.env" --journal-wait 0 "$@" > "$W/$cas.log" 2>&1
}

mkdir -p "$W/ok/srv/bench/run/steps"; : > "$W/ok/srv/bench/run/steps/s3env.done"
run ok --fingerprint "$FP"; rc=$?
[ "$rc" -eq 0 ] && cmp -s "$W/s3.env" "$W/ok/etc/bench/s3.env" && [ "$(stat -c %a "$W/ok/etc/bench/s3.env")" = 600 ] \
  && grep -q 'étape s3env passée' "$W/ok.log" \
  && ok "attend sshd, vérifie l'empreinte, livre en mode 600, voit l'étape s3env" || fail "nominal (rc=$rc) : $(tail -3 "$W/ok.log")"
grep -q 'StrictHostKeyChecking=yes' "$W/ok/ssh.log" && ok "ssh n'accepte que la clé épinglée" || fail "StrictHostKeyChecking"
[ "$(ls -A "$W/ok/etc/bench")" = s3.env ] && ok "aucun fichier provisoire laissé" || fail "reste : $(ls -A "$W/ok/etc/bench")"

run mismatch --fingerprint "$FP_OTHER"; rc=$?
[ "$rc" -eq 3 ] && [ ! -e "$W/mismatch/ssh.log" ] && [ ! -e "$W/mismatch/etc/bench" ] && grep -q REFUS "$W/mismatch.log" \
  && ok "empreinte différente : refus (3), aucune session ssh ouverte" || fail "empreinte différente (rc=$rc)"

mkdir -p "$W/late/srv/bench/run"; echo s3env-missing > "$W/late/srv/bench/run/stop-reason"
run late --fingerprint "$FP"; rc=$?
[ "$rc" -eq 4 ] && grep -q 'TROP TARD' "$W/late.log" && ok "livraison trop tardive signalée (4)" || fail "livraison tardive (rc=$rc)"

run pending --fingerprint "$FP"; rc=$?
[ "$rc" -eq 0 ] && grep -q 'non vérifiée' "$W/pending.log" && ok "étape non encore passée : avertissement, sortie 0" || fail "étape en attente (rc=$rc)"

grep -v SECRET_KEY "$W/s3.env" > "$W/partiel.env"; chmod 600 "$W/partiel.env"
run partiel --fingerprint "$FP" --s3env "$W/partiel.env"; rc=$?
[ "$rc" -eq 1 ] && grep -q 'BENCH_S3_SECRET_KEY' "$W/partiel.log" && ok "secret incomplet refusé, nom cité" || fail "secret incomplet (rc=$rc)"

! grep -rqF -- "$SECRET" "$W"/*.log "$W"/*/ssh.log && ok "aucune valeur de secret dans la sortie ni dans argv" || fail "valeur de secret visible"
[ -z "$(ls -A "$W/tmp")" ] && ok "répertoire de travail supprimé" || fail "reste dans TMPDIR"

[ "$RC" -eq 0 ] && printf 'PASS deliver-s3env.test.sh (%s)\n' "$W" || printf 'FAIL deliver-s3env.test.sh — voir %s\n' "$W"
exit "$RC"
