#!/usr/bin/env bash
# Link (or copy) this checkout into ~/.local so the desktop launcher, CLI,
# tray helper and VRM viewer all run from this folder.
#
#   ./install.sh          # symlink (recommended for a git checkout)
#   ./install.sh --copy   # copy files instead (self-contained install)
#
# Override the destination with PREFIX=/some/prefix ./install.sh
set -euo pipefail

REPO="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
PREFIX="${PREFIX:-$HOME/.local}"
BIN="$PREFIX/bin"
SHARE="$PREFIX/share"
DATA="$SHARE/aistack"
MODE="link"
[[ "${1:-}" == "--copy" ]] && MODE="copy"

say() { printf '  %s\n' "$*"; }

install_path() {
  local src="$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  rm -rf "$dst"
  if [[ "$MODE" == "copy" ]]; then
    cp -a "$src" "$dst"
  else
    ln -sfn "$src" "$dst"
  fi
  say "$dst"
}

echo "Installing Rosark from $REPO ($MODE → $PREFIX)"

# Executables
install_path "$REPO/src/aistack/aistack" "$BIN/aistack"
install_path "$REPO/src/aistack-gtk/aistack-gtk" "$BIN/aistack-gtk"
install_path "$REPO/src/aistack-tray/aistack-tray" "$BIN/aistack-tray"
chmod +x "$BIN/aistack" "$BIN/aistack-gtk" "$BIN/aistack-tray"

# Runtime resources
install_path "$REPO/src/vrm-viewer" "$DATA/vrm-viewer"
install_path "$REPO/share/icons/hicolor/64x64/apps/rosark-tray.png" "$DATA/rosark-tray.png"

# Drop launchers/icons left behind by older AI Stack-branded installs.
for legacy in \
  "$SHARE/applications/io.github.aistack.Manager.desktop" \
  "$SHARE/applications/aistack-cli.desktop" \
  "$SHARE/icons/hicolor/64x64/apps/io.github.aistack.Manager.png" \
  "$DATA/aistack-tray.png"; do
  rm -rf "$legacy"
done

# Bundled icons
for icon in aistack-build-symbolic.svg aistack-conversation-symbolic.svg; do
  install_path "$REPO/share/icons/hicolor/scalable/actions/$icon" \
    "$SHARE/icons/hicolor/scalable/actions/$icon"
done
for icon in "$REPO"/share/icons/hicolor/*x*/apps/io.github.rosark.Rosark.png; do
  [[ -f "$icon" ]] || continue
  size_dir="$(basename "$(dirname "$(dirname "$icon")")")"
  install_path "$icon" "$SHARE/icons/hicolor/$size_dir/apps/io.github.rosark.Rosark.png"
done
install_path "$REPO/share/icons/hicolor/scalable/apps/io.github.rosark.Rosark.svg" \
  "$SHARE/icons/hicolor/scalable/apps/io.github.rosark.Rosark.svg"

# Desktop entries (absolute Exec paths work in every launcher)
mkdir -p "$SHARE/applications"
sed "s|^Exec=.*|Exec=$BIN/aistack-gtk|" \
  "$REPO/share/applications/io.github.rosark.Rosark.desktop" \
  > "$SHARE/applications/io.github.rosark.Rosark.desktop"
say "$SHARE/applications/io.github.rosark.Rosark.desktop"
if [[ -f "$REPO/share/applications/rosark-cli.desktop" ]]; then
  sed "s|^Exec=.*|Exec=$BIN/aistack menu|" \
    "$REPO/share/applications/rosark-cli.desktop" \
    > "$SHARE/applications/rosark-cli.desktop"
  say "$SHARE/applications/rosark-cli.desktop"
fi

command -v gtk-update-icon-cache >/dev/null 2>&1 && \
  gtk-update-icon-cache -f -t "$SHARE/icons/hicolor" >/dev/null 2>&1 || true
command -v update-desktop-database >/dev/null 2>&1 && \
  update-desktop-database "$SHARE/applications" >/dev/null 2>&1 || true

echo "Done. Run 'aistack-gtk' or launch “Rosark” from your app menu."
