<p align="center">
  <img src="share/icons/hicolor/256x256/apps/io.github.rosark.Rosark.png" alt="Rosark logo" width="200">
</p>

# Rosark

A local desktop control center for AI models, tools, MCP servers, chat and
avatars.

The project is entirely self-contained in this folder:

- **`rosark-gtk`** — GTK 4 / libadwaita app: Chat, Settings, Sessions,
  Libraries (avatars, wardrobe, movements), Tools and MCP control.
- **`rosark-tray`** — system tray helper with quick actions and a voice meter.
- **`rosark`** — CLI companion (`rosark status`, `rosark up`, `rosark doctor`, …).
- **`vrm-viewer`** — Electron renderer for VRM avatars with a chatbox, TTS,
  desktop mode, selfie awareness and optional Spout2/PipeWire output for OBS.
  
<p align="center">
  <a href="https://www.youtube.com/live/hw9duU24doY?si=rxjU70xamT4dXptr" title="Watch the Rosark demo video">
    <img src="https://img.youtube.com/vi/hw9duU24doY/maxresdefault.jpg" alt="Watch the Rosark demo video on YouTube" width="640">
  </a>
</p>

## Quick start

Requirements: Linux with Python 3.10+, PyGObject with GTK 4, libadwaita and
Cairo (`python3-gi`, `python3-gi-cairo`, `python3-cairo`, `gir1.2-gtk-4.0`,
`gir1.2-adw-1`), Electron, Node.js (only used for checks/dev), `bash`, `jq`
and `curl`.

Optional extras discovered automatically when installed: GStreamer
(`gst-launch-1.0` + `pipewiresink` for Spout2/OBS output), `xdotool` (desktop
avatar layering), `whisper` / `ffplay` / `pico2wave` (voice), `rg` (fast file
search), and the backends you want to manage (`opencode`, `lms`, `hermes`,
`locally-uncensored`, `strata`, `gpt4all`).

Run straight from the checkout:

```bash
./src/rosark-gtk/rosark-gtk      # GUI
./src/rosark/rosark --help       # CLI
./src/rosark-tray/rosark-tray    # tray helper
```

Or install menu entries and command symlinks into `~/.local`:

```bash
./install.sh          # symlinks this checkout (recommended for development)
./install.sh --copy   # copies files instead (self-contained install)
./uninstall.sh        # removes the links/files, keeps your settings
```

## Install from the AUR

Rosark is also available on the Arch User Repository as `rosark`:

```bash
yay -S rosark
# or: paru -S rosark
```

## Configuration

Settings live in `~/.config/rosark/` (`config.json`, `avatar-chat.json`,
`sessions/`, optional API keys). Nothing in that folder is part of this
repository, so your keys and chats are never committed.

## Repository layout

```
src/
  rosark/            CLI (bash)
  rosark-gtk/        GTK 4 / libadwaita desktop app (Python)
  rosark-tray/       tray helper (Python + Gtk)
  vrm-viewer/         Electron VRM viewer (JS, HTML, CSS, three.js, VRMA clips)
share/
  applications/       .desktop entries
  icons/              app, tray and symbolic action icons
docs/                 CLI reference
scripts/              helper scripts (rebrand, dev checks)
```

## Third-party components

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Bundled MIT-licensed:
three.js, @pixiv/three-vrm, and the VRMA motion clips (Amica).
