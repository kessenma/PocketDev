#!/bin/bash
# Install the PocketDev vault on macOS or Linux.
#
#   sudo scripts/vault/install.sh [--run-as <user>] [--binary <path>] [--dry-run]
#
# What it changes (all reversible with scripts/vault/uninstall.sh --purge):
#   - creates a hidden system user/group (_pocketdevvault on macOS, pocketdev-vault on Linux)
#   - creates the vault root: /var/db/pocketdev-vault (macOS) or /var/lib/pocketdev-vault (Linux)
#   - installs the binary to /usr/local/libexec/pocketdev-vault, plus /usr/local/bin/secret
#     and /usr/local/bin/pocketdev-vault
#   - adds /etc/sudoers.d/pocketdev-vault so the vault can run approved commands as --run-as
#   - installs and starts a LaunchDaemon (run.pocketdev.vault) or systemd unit (pocketdev-vault)
#
# Re-running it upgrades the binary and keeps the vault's keys and paired phones.
set -euo pipefail

DRY_RUN=0
RUN_AS="${SUDO_USER:-}"
BINARY=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

while [ $# -gt 0 ]; do
  case "$1" in
    --run-as) RUN_AS="$2"; shift 2 ;;
    --binary) BINARY="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 64 ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
run() {
  if [ "$DRY_RUN" = 1 ]; then printf '    [dry-run] %s\n' "$*"; else "$@"; fi
}
write_file() { # write_file <path> <mode> <owner:group>  (content on stdin)
  local path="$1" mode="$2" owner="$3" tmp
  if [ "$DRY_RUN" = 1 ]; then
    printf '    [dry-run] write %s (%s %s):\n' "$path" "$mode" "$owner"
    sed 's/^/        /'
    return
  fi
  tmp="$(mktemp)"
  cat > "$tmp"
  install -m "$mode" -o "${owner%%:*}" -g "${owner##*:}" "$tmp" "$path"
  rm -f "$tmp"
}

OS="$(uname -s)"
case "$OS" in
  Darwin)
    VAULT_USER=_pocketdevvault
    ROOT=/var/db/pocketdev-vault
    ROOT_GROUP=wheel
    ;;
  Linux)
    VAULT_USER=pocketdev-vault
    ROOT=/var/lib/pocketdev-vault
    ROOT_GROUP=root
    ;;
  *) die "unsupported OS: $OS" ;;
esac
LIBEXEC=/usr/local/libexec/pocketdev-vault
SUDOERS=/etc/sudoers.d/pocketdev-vault

[ "$DRY_RUN" = 1 ] || [ "$(id -u)" = 0 ] || die "run with sudo"
[ -n "$RUN_AS" ] || die "--run-as <user> is required (the account your AI agents run as)"
id "$RUN_AS" >/dev/null 2>&1 || die "no such user: $RUN_AS"
[ "$RUN_AS" != root ] || die "--run-as root defeats the vault: agents running as root can read its keys"
[ "$RUN_AS" != "$VAULT_USER" ] || die "--run-as must be the developer account, not the vault user"

if [ "$OS" = Darwin ]; then
  RUN_AS_HOME="$(dscl . -read "/Users/$RUN_AS" NFSHomeDirectory | awk '{print $2}')"
else
  RUN_AS_HOME="$(getent passwd "$RUN_AS" | cut -d: -f6)"
fi

if [ -z "$BINARY" ]; then
  if [ "$OS" = Darwin ]; then
    BINARY="$REPO_ROOT/apps/vault/dist/pocketdev-vault"
  else
    case "$(uname -m)" in
      x86_64) BINARY="$REPO_ROOT/apps/vault/dist/pocketdev-vault-linux-x64" ;;
      aarch64|arm64) BINARY="$REPO_ROOT/apps/vault/dist/pocketdev-vault-linux-arm64" ;;
      *) die "unsupported CPU: $(uname -m)" ;;
    esac
  fi
fi
[ -x "$BINARY" ] || die "vault binary not found at $BINARY (build it: pnpm --filter @pocketdev/vault build)"
VERSION="$("$BINARY" version)" || die "$BINARY doesn't run"
say "Installing pocketdev-vault $VERSION; approved commands will run as $RUN_AS ($RUN_AS_HOME)"

# ── User ──────────────────────────────────────────────────────────────────────
if id "$VAULT_USER" >/dev/null 2>&1; then
  say "User $VAULT_USER exists"
elif [ "$OS" = Darwin ]; then
  VID=""
  for candidate in $(seq 400 499); do
    if ! dscl . -list /Users UniqueID | awk '{print $2}' | grep -qx "$candidate" &&
       ! dscl . -list /Groups PrimaryGroupID | awk '{print $2}' | grep -qx "$candidate"; then
      VID="$candidate"; break
    fi
  done
  [ -n "$VID" ] || die "no free system id between 400 and 499"
  say "Creating hidden user and group $VAULT_USER (id $VID)"
  run dscl . -create "/Groups/$VAULT_USER"
  run dscl . -create "/Groups/$VAULT_USER" PrimaryGroupID "$VID"
  run dscl . -create "/Groups/$VAULT_USER" Password '*'
  run dscl . -create "/Users/$VAULT_USER"
  run dscl . -create "/Users/$VAULT_USER" UniqueID "$VID"
  run dscl . -create "/Users/$VAULT_USER" PrimaryGroupID "$VID"
  run dscl . -create "/Users/$VAULT_USER" UserShell /usr/bin/false
  run dscl . -create "/Users/$VAULT_USER" NFSHomeDirectory /var/empty
  run dscl . -create "/Users/$VAULT_USER" RealName "PocketDev Vault"
  run dscl . -create "/Users/$VAULT_USER" Password '*'
  run dscl . -create "/Users/$VAULT_USER" IsHidden 1
else
  say "Creating system user $VAULT_USER"
  run useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$VAULT_USER"
fi

# ── Directories ───────────────────────────────────────────────────────────────
say "Creating $ROOT"
run install -d -m 0755 -o root -g "$ROOT_GROUP" "$ROOT"
run install -d -m 0700 -o "$VAULT_USER" -g "$VAULT_USER" "$ROOT/data"
run install -d -m 0755 -o "$VAULT_USER" -g "$VAULT_USER" "$ROOT/run"
run install -d -m 0755 -o "$VAULT_USER" -g "$VAULT_USER" "$ROOT/exec"

# ── Binary + commands ─────────────────────────────────────────────────────────
# Root-owned, so the developer account (and its agents) can't replace the code the vault runs.
say "Installing $LIBEXEC"
run install -d -m 0755 -o root -g "$ROOT_GROUP" /usr/local/libexec /usr/local/bin
run install -m 0755 -o root -g "$ROOT_GROUP" "$BINARY" "$LIBEXEC"
write_file /usr/local/bin/secret 0755 "root:$ROOT_GROUP" <<EOF
#!/bin/sh
exec $LIBEXEC secret "\$@"
EOF
run ln -sf "$LIBEXEC" /usr/local/bin/pocketdev-vault

# ── sudoers ───────────────────────────────────────────────────────────────────
say "Allowing $VAULT_USER to run approved commands as $RUN_AS ($SUDOERS)"
SUDOERS_CONTENT="# Installed by PocketDev (scripts/vault/install.sh).
# The vault runs commands you approved on your phone as $RUN_AS.
Defaults:$VAULT_USER !requiretty
$VAULT_USER ALL=($RUN_AS) NOPASSWD: ALL
"
if [ "$DRY_RUN" = 1 ]; then
  printf '%s' "$SUDOERS_CONTENT" | write_file "$SUDOERS" 0440 "root:$ROOT_GROUP"
else
  TMP_SUDOERS="$(mktemp)"
  printf '%s' "$SUDOERS_CONTENT" > "$TMP_SUDOERS"
  visudo -cf "$TMP_SUDOERS" >/dev/null || { rm -f "$TMP_SUDOERS"; die "generated sudoers file failed visudo -c"; }
  install -m 0440 -o root -g "$ROOT_GROUP" "$TMP_SUDOERS" "$SUDOERS"
  rm -f "$TMP_SUDOERS"
fi

# ── Service ───────────────────────────────────────────────────────────────────
if [ "$OS" = Darwin ]; then
  PLIST=/Library/LaunchDaemons/run.pocketdev.vault.plist
  LOG=/var/log/pocketdev-vault.log
  say "Installing LaunchDaemon $PLIST"
  run touch "$LOG"
  run chown "$VAULT_USER:$VAULT_USER" "$LOG"
  run chmod 0640 "$LOG"
  write_file "$PLIST" 0644 root:wheel <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>run.pocketdev.vault</string>
  <key>ProgramArguments</key>
  <array>
    <string>$LIBEXEC</string>
    <string>serve</string>
  </array>
  <key>UserName</key><string>$VAULT_USER</string>
  <key>GroupName</key><string>$VAULT_USER</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>POCKETDEV_VAULT_RUN_AS</key><string>$RUN_AS</string>
    <key>POCKETDEV_VAULT_RUN_AS_HOME</key><string>$RUN_AS_HOME</string>
  </dict>
  <key>Umask</key><integer>63</integer>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
  run launchctl bootout system/run.pocketdev.vault 2>/dev/null || true
  run launchctl bootstrap system "$PLIST"
else
  UNIT=/etc/systemd/system/pocketdev-vault.service
  say "Installing systemd unit $UNIT"
  write_file "$UNIT" 0644 root:root <<EOF
[Unit]
Description=PocketDev Vault
After=network.target

[Service]
User=$VAULT_USER
Group=$VAULT_USER
Environment=POCKETDEV_VAULT_RUN_AS=$RUN_AS
Environment=POCKETDEV_VAULT_RUN_AS_HOME=$RUN_AS_HOME
ExecStart=$LIBEXEC serve
UMask=0077
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
  run systemctl daemon-reload
  run systemctl enable pocketdev-vault
  run systemctl restart pocketdev-vault
fi

if [ "$DRY_RUN" = 1 ]; then
  say "Dry run finished; nothing was changed."
  exit 0
fi

say "Waiting for the vault to start"
for _ in $(seq 1 40); do
  [ -S "$ROOT/run/vault.sock" ] && break
  sleep 0.25
done
[ -S "$ROOT/run/vault.sock" ] || die "the vault didn't start; check $( [ "$OS" = Darwin ] && echo /var/log/pocketdev-vault.log || echo 'journalctl -u pocketdev-vault')"
/usr/local/bin/secret status || true
cat <<EOF

Done. Next:
  1. Pair your phone:   sudo pocketdev-vault pair
     (then in PocketDev: Settings → Secret vault → Pair vault)
  2. Try it:            secret run demo -- /bin/sh -c 'read s; echo "got \${#s} characters"'
EOF
