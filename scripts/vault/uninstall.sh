#!/bin/bash
# Remove the PocketDev vault.
#
#   sudo scripts/vault/uninstall.sh [--purge] [--dry-run]
#
# Stops the service and removes the binary, commands and sudoers rule.
# --purge also deletes the vault's keys, paired phones, audit log and system user.
# Without --purge, re-installing later keeps the same keys, so phones stay paired.
set -euo pipefail

PURGE=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 64 ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
run() { if [ "$DRY_RUN" = 1 ]; then printf '    [dry-run] %s\n' "$*"; else "$@"; fi; }

[ "$DRY_RUN" = 1 ] || [ "$(id -u)" = 0 ] || { echo "error: run with sudo" >&2; exit 1; }

if [ "$(uname -s)" = Darwin ]; then
  VAULT_USER=_pocketdevvault
  ROOT=/var/db/pocketdev-vault
  say "Stopping the LaunchDaemon"
  run launchctl bootout system/run.pocketdev.vault 2>/dev/null || true
  run rm -f /Library/LaunchDaemons/run.pocketdev.vault.plist
else
  VAULT_USER=pocketdev-vault
  ROOT=/var/lib/pocketdev-vault
  say "Stopping the systemd unit"
  run systemctl disable --now pocketdev-vault 2>/dev/null || true
  run rm -f /etc/systemd/system/pocketdev-vault.service
  run systemctl daemon-reload
fi

say "Removing the binary, commands and sudoers rule"
run rm -f /usr/local/libexec/pocketdev-vault /usr/local/bin/secret /usr/local/bin/pocketdev-vault /etc/sudoers.d/pocketdev-vault
run rm -rf "$ROOT/run" "$ROOT/exec"

if [ "$PURGE" = 1 ]; then
  say "Deleting $ROOT (keys, paired phones, audit log) and user $VAULT_USER"
  run rm -rf "$ROOT"
  run rm -f /var/log/pocketdev-vault.log
  if id "$VAULT_USER" >/dev/null 2>&1; then
    if [ "$(uname -s)" = Darwin ]; then
      run dscl . -delete "/Users/$VAULT_USER"
      run dscl . -delete "/Groups/$VAULT_USER" 2>/dev/null || true
    else
      run userdel "$VAULT_USER"
    fi
  fi
else
  say "Kept $ROOT/data (keys and paired phones). Use --purge to delete it."
fi
say "Done."
