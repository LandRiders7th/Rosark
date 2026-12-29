#!/usr/bin/env bash
# Remove the links/files install.sh placed in ~/.local. Your settings in
# ~/.config/rosark and session history are left untouched.
set -euo pipefail

PREFIX="${PREFIX:-$HOME/.local}"
BIN="$PREFIX/bin"
SHARE="$PREFIX/share"
DATA="$SHARE/rosark"

remove_path() {
  local path="$1"
  if [[ -e "$path" || -L "$path" ]]; then
    rm -rf "$path"
    printf '  removed %s\n' "$path"
  fi
}

for f in "$BIN/rosark" "$BIN/rosark-gtk" "$BIN/rosark-qt" "$BIN/rosark-tray"; do
  remove_path "$f"
done
remove_path "$DATA/VERSION"
remove_path "$DATA/vrm-viewer"
remove_path "$DATA/rosark-tray.png"
rmdir "$DATA" 2>/dev/null || true
remove_path "$SHARE/icons/hicolor/scalable/actions/rosark-build-symbolic.svg"
remove_path "$SHARE/icons/hicolor/scalable/actions/rosark-conversation-symbolic.svg"
for icon in "$SHARE"/icons/hicolor/*x*/apps/io.github.rosark.Rosark.png; do
  remove_path "$icon"
done
remove_path "$SHARE/icons/hicolor/scalable/apps/io.github.rosark.Rosark.svg"
remove_path "$SHARE/applications/io.github.rosark.Rosark.desktop"
remove_path "$SHARE/applications/rosark-cli.desktop"
command -v gtk-update-icon-cache >/dev/null 2>&1 && \
  gtk-update-icon-cache -f -t "$SHARE/icons/hicolor" >/dev/null 2>&1 || true
command -v update-desktop-database >/dev/null 2>&1 && \
  update-desktop-database "$SHARE/applications" >/dev/null 2>&1 || true

echo "Uninstalled. Settings remain in ~/.config/rosark."
