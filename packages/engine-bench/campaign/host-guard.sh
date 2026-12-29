#!/usr/bin/env bash
# host-guard.sh — à sourcer en tête des recettes et des répétitions :
#   . "$B/host-guard.sh" || exit 2
#
# Incident du 22/12/2026 : une répétition lancée sur le poste a atteint le vrai
# systemctl et a éteint la machine. Une recette refuse donc de démarrer quand
# systemd tourne ici (/run/systemd/system) hors conteneur, sauf sur une VM louée
# (cloud-id écrit par cloud-init, même preuve que guarded_poweroff). Les marqueurs
# sont des fichiers : aucune variable d'environnement ne lève le refus.
if [ -d /run/systemd/system ] && [ ! -e /.dockerenv ] && [ ! -e /run/.containerenv ] \
   && [ ! -e /run/systemd/container ]; then
  _host_guard_cloud=
  # Lire jusqu'à EOF ; un NUL termine read avec succès et invalide la preuve.
  if { IFS= read -r -d '' _host_guard_cloud < /run/cloud-init/cloud-id; } 2>/dev/null; then
    _host_guard_cloud=
  fi
  _host_guard_cloud=${_host_guard_cloud%$'\n'}
  case "$_host_guard_cloud" in
    scaleway|openstack) ;;
    *)
      printf 'REFUS host-system-bus : %s ne démarre pas hors conteneur, le bus système de cette machine est atteignable.\n' "$(basename -- "$0")" >&2
      printf 'Lancer ce script dans un conteneur sans accès au bus système (ne monter ni /run/systemd ni /run/dbus).\n' >&2
      exit 2
      ;;
  esac
  unset _host_guard_cloud
fi
