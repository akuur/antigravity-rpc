#!/usr/bin/env bash
# Installs antigravity-rpc for the current user.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="$HOME/.local/share/antigravity-rpc"
CONFIG_DIR="$HOME/.config/antigravity-rpc"
BIN_DIR="$HOME/.local/bin"
UNIT_DIR="$HOME/.config/systemd/user"

DRY_RUN=0
NO_SERVICE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --no-service) NO_SERVICE=1 ;;
    -h|--help)
      echo "Usage: ./install.sh [--dry-run] [--no-service]"
      exit 0
      ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  would:'; printf ' %q' "$@"; echo
  else
    "$@"
  fi
}

command -v node >/dev/null || { echo "Node.js is required (>= 22.5 for node:sqlite)." >&2; exit 1; }
NODE_VERSION="$(node -p 'process.versions.node')"
if [ "$(printf '%s\n22.5.0\n' "$NODE_VERSION" | sort -V | head -n1)" != "22.5.0" ]; then
  echo "Node.js >= 22.5 required (found $NODE_VERSION)." >&2
  exit 1
fi

echo "Installing antigravity-rpc"
run install -d "$DATA_DIR" "$CONFIG_DIR" "$BIN_DIR" "$UNIT_DIR"
run install -m 0644 "$REPO_DIR/presence.js" "$DATA_DIR/presence.js"
run install -m 0644 "$REPO_DIR/README.md" "$DATA_DIR/README.md"
run install -m 0644 "$REPO_DIR/models.bundled.json" "$DATA_DIR/models.bundled.json"
if [ -f "$CONFIG_DIR/config.json" ]; then
  echo "Keeping existing $CONFIG_DIR/config.json"
else
  run install -m 0600 "$REPO_DIR/config.example.json" "$CONFIG_DIR/config.json"
  echo "Created $CONFIG_DIR/config.json (uses the shared app ID by default; set discord.appId to override)."
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "  would write: $BIN_DIR/antigravity-rpc"
else
  cat > "$BIN_DIR/antigravity-rpc" <<EOF
#!/usr/bin/env bash
exec node "$DATA_DIR/presence.js" "\$@"
EOF
  chmod 0755 "$BIN_DIR/antigravity-rpc"
fi

run install -m 0644 "$REPO_DIR/antigravity-rpc.service" "$UNIT_DIR/antigravity-rpc.service"

if [ "$NO_SERVICE" -eq 0 ] && command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  run systemctl --user daemon-reload
  run systemctl --user enable --now antigravity-rpc.service
  echo "Service enabled. Logs: journalctl --user -u antigravity-rpc -f"
else
  echo "Skipped systemd. Start manually: $BIN_DIR/antigravity-rpc"
fi

echo
echo "Optional: replace discord.appId in $CONFIG_DIR/config.json with your own app ID."
echo "Check detection: antigravity-rpc --status"
