#!/usr/bin/env bash
# Rebrand Rosark before publishing: change the display name, the app id and/or
# the app icon, all in one pass.
#
#   ./scripts/rebrand.sh --name "My App"
#   ./scripts/rebrand.sh --name "My App" --app-id "com.example.MyApp"
#   ./scripts/rebrand.sh --icon path/to/icon.svg   # or .png
#
# The internal runtime folder ~/.config/aistack and the CLI command names are
# intentionally left as-is so existing settings and sessions keep loading.
set -euo pipefail

REPO="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
NAME=""
APP_ID=""
ICON=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) NAME="${2:-}"; shift 2 ;;
    --app-id) APP_ID="${2:-}"; shift 2 ;;
    --icon) ICON="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ -n "$NAME" || -n "$APP_ID" || -n "$ICON" ]] || { sed -n '2,11p' "$0"; exit 2; }
[[ -n "$APP_ID" && ! "$APP_ID" =~ ^[A-Za-z][A-Za-z0-9._-]*$ ]] && {
  echo "app id must look like com.example.MyApp" >&2; exit 2; }

python3 - "$REPO" "$NAME" "$APP_ID" "$ICON" <<'PY'
import glob
import os
import re
import shutil
import subprocess
import sys

repo, name, app_id, icon = sys.argv[1:5]
OLD_NAME = "Rosark"
OLD_SLUG = "rosark"
OLD_ID = "io.github.rosark.Rosark"
current_id = app_id or OLD_ID
slug = (
    re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or OLD_SLUG
    if name else OLD_SLUG
)
upper = (
    re.sub(r"[^A-Za-z0-9]+", "-", name).strip("-").upper() or OLD_NAME.upper()
    if name else OLD_NAME.upper()
)

name_files = [
    "src/aistack-gtk/aistack-gtk",
    "src/aistack-tray/aistack-tray",
    "src/aistack/aistack",
    "src/vrm-viewer/main.js",
    "src/vrm-viewer/viewer.js",
    "src/vrm-viewer/viewer.html",
    "src/vrm-viewer/style.css",
    "src/vrm-viewer/package.json",
    "src/vrm-viewer/vrma/README.md",
    f"share/applications/{current_id}.desktop",
    f"share/applications/{OLD_SLUG}-cli.desktop",
    f"share/icons/hicolor/scalable/apps/{current_id}.svg",
    "install.sh",
    "uninstall.sh",
    "README.md",
    f"docs/{OLD_NAME.upper()}.md",
]
id_files = [
    "src/aistack-gtk/aistack-gtk",
    "src/aistack-tray/aistack-tray",
    f"share/applications/{OLD_ID}.desktop",
    "install.sh",
    "uninstall.sh",
    "README.md",
    f"docs/{OLD_NAME.upper()}.md",
]

def read(rel):
    p = os.path.join(repo, rel)
    return open(p, encoding="utf-8").read() if os.path.exists(p) else None

def write(rel, text):
    with open(os.path.join(repo, rel), "w", encoding="utf-8") as handle:
        handle.write(text)

# 1. App ID: update identifiers and rename the desktop entry / icon assets.
if app_id:
    for rel in id_files:
        s = read(rel)
        if s is not None:
            write(rel, s.replace(OLD_ID, current_id))
    desktop_old = os.path.join(repo, "share/applications", f"{OLD_ID}.desktop")
    desktop_new = os.path.join(repo, "share/applications", f"{current_id}.desktop")
    if os.path.exists(desktop_old) and desktop_old != desktop_new:
        os.replace(desktop_old, desktop_new)
    for old in glob.glob(os.path.join(repo, "share/icons/hicolor/*/apps", f"{OLD_ID}.*")):
        new = os.path.join(os.path.dirname(old), os.path.basename(old).replace(OLD_ID, current_id, 1))
        if old != new:
            os.replace(old, new)

# 2. Display name: replace user-visible text without touching the app ID even
#    when the new name is a substring of it (e.g. "Rosark" in the default ID).
if name:
    app_id_token = "__ROSARK_APP_ID__"
    for rel in name_files:
        s = read(rel)
        if s is None:
            continue
        s = s.replace(current_id, app_id_token)
        s = s.replace(OLD_NAME, name)
        s = s.replace(app_id_token, current_id)
        s = s.replace(f"{OLD_SLUG}-tray", f"{slug}-tray")
        s = s.replace(f"{OLD_SLUG}-cli", f"{slug}-cli")
        s = s.replace(f"{OLD_SLUG}-vrm-viewer", f"{slug}-vrm-viewer")
        s = s.replace(f"docs/{OLD_NAME.upper()}.md", f"docs/{upper}.md")
        write(rel, s)
    for old, new in (
        (f"share/applications/{OLD_SLUG}-cli.desktop", f"share/applications/{slug}-cli.desktop"),
        (f"share/icons/hicolor/64x64/apps/{OLD_SLUG}-tray.png", f"share/icons/hicolor/64x64/apps/{slug}-tray.png"),
        (f"docs/{OLD_NAME.upper()}.md", f"docs/{upper}.md"),
    ):
        op, np = os.path.join(repo, old), os.path.join(repo, new)
        if os.path.exists(op) and op != np:
            os.replace(op, np)

# 3. Icon: install a new SVG/PNG source across all hicolor sizes and the tray.
if icon:
    icon = os.path.abspath(icon)
    if not os.path.isfile(icon):
        sys.exit(f"icon not found: {icon}")
    scalable = os.path.join(repo, "share/icons/hicolor/scalable/apps", f"{current_id}.svg")
    if icon.lower().endswith(".svg"):
        os.makedirs(os.path.dirname(scalable), exist_ok=True)
        shutil.copyfile(icon, scalable)
        if name:
            svg_text = read(os.path.relpath(scalable, repo))
            svg_text = re.sub(
                r"(<title>)[^<]*(</title>)", rf"\g<1>{name}\g<2>", svg_text, count=1
            )
            write(os.path.relpath(scalable, repo), svg_text)
        svg_source = icon
    else:
        if os.path.exists(scalable):
            os.remove(scalable)
        svg_source = None
    for size in (16, 24, 32, 48, 64, 128, 256, 512):
        out_dir = os.path.join(repo, "share/icons/hicolor", f"{size}x{size}", "apps")
        os.makedirs(out_dir, exist_ok=True)
        out = os.path.join(out_dir, f"{current_id}.png")
        if svg_source and shutil.which("rsvg-convert"):
            subprocess.run(["rsvg-convert", "-w", str(size), "-h", str(size), svg_source, "-o", out], check=True)
        else:
            try:
                from PIL import Image
            except ImportError:
                if size == 64:
                    shutil.copyfile(icon, out)
                continue
            im = Image.open(svg_source or icon).convert("RGBA")
            im.resize((size, size), Image.LANCZOS).save(out, optimize=True)
    tray = os.path.join(repo, "share/icons/hicolor/64x64/apps", f"{slug}-tray.png")
    app64 = os.path.join(repo, "share/icons/hicolor/64x64/apps", f"{current_id}.png")
    if os.path.exists(app64):
        shutil.copyfile(app64, tray)
    print("installed icon ->", os.path.relpath(app64, repo))
print("rebranded")
PY

# Cheap syntax checks so a rename cannot break the tree.
python3 -c "compile(open('$REPO/src/aistack-gtk/aistack-gtk').read(), 'aistack-gtk', 'exec')"
python3 -c "compile(open('$REPO/src/aistack-tray/aistack-tray').read(), 'aistack-tray', 'exec')"
bash -n "$REPO/src/aistack/aistack"
bash -n "$REPO/install.sh"
bash -n "$REPO/uninstall.sh"
node --check "$REPO/src/vrm-viewer/main.js" 2>/dev/null || true
node --check "$REPO/src/vrm-viewer/viewer.js" 2>/dev/null || true

echo "Name:   ${NAME:-unchanged}"
echo "App ID: ${APP_ID:-unchanged}"
echo "Re-run ./install.sh afterwards so the launcher picks up the new name/icon."
