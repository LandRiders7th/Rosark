<p align="center">
  <img src="share/icons/hicolor/256x256/apps/io.github.rosark.Rosark.png" alt="Rosark logo" width="200">
</p>

# Rosark - Open Beta

A local desktop control center for AI models, tools, MCP servers, chat and
avatars.

The project is entirely self-contained in this folder:

- **`rosark-gtk`** — GTK 4 / libadwaita app: Chat, Settings, Sessions,
  Libraries (avatars, wardrobe, movements), Tools and MCP control.
- **`rosark-qt`** — Qt 6 interface mirroring the GTK 4 app: Chat, Settings,
  Sessions, Models, Tools/MCP control, speech and voice, the Avatar, Movement,
  Theme and Lighting libraries, Diagnostics and About. It shares Rosark's
  config, themes, appearance profiles, session storage and chat backend, and
  can be switched from the Theme library Interface section (or with
  `ROSARK_UI_TOOLKIT=qt`).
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
and `curl`. The Qt 6 interface additionally needs PySide6 with Qt 6 SVG and
Widgets (`pyside6` / `python3-pyside6` / `qt6-base` + `qt6-svg` depending on
your distribution). Both interfaces drive the same Electron VRM viewer and
`src/rosark-tray` helper.

Optional extras discovered automatically when installed: GStreamer
(`gst-launch-1.0` + `pipewiresink` for Spout2/OBS output), `xdotool` (desktop
avatar layering), `whisper` / `ffplay` / `pico2wave` / `pocket-tts` /
VoiceStudio (voice), `rg` (fast file search), and the backends you want to
manage (`opencode`, `lms`, `hermes`, `locally-uncensored`, `strata`,
`gpt4all`).

Run straight from the checkout:

```bash
./src/rosark-gtk/rosark-gtk      # GTK 4 GUI (launches the configured interface)
./src/rosark-qt/rosark-qt        # Qt 6 GUI
./src/rosark/rosark --help       # CLI
./src/rosark-tray/rosark-tray    # tray helper
```

Both GUIs expose the same features, including local/API model routing, LM
Studio/Hermes/Strata/GPT4All/Locally Uncensored endpoints, named API profiles,
MCP servers and system tools, session browsing/preview/folders/import/export/
fork/merge, chat attachments and vision, shared transcript with the avatar,
TTS engines/voices, microphone voice input with wake words, desktop reply
bubbles, configurable tray rings/token indicators, VRM library previews and
editable themes, lighting, camera and frame layers.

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
  rosark-qt/         Qt 6 desktop app (Python + PySide6)
  rosark-tray/       tray helper (Python + Gtk)
  vrm-viewer/         Electron VRM viewer (JS, HTML, CSS, three.js, VRM animation loader)
share/
  applications/       .desktop entries
  icons/              app, tray and symbolic action icons
docs/                 CLI reference
scripts/              helper scripts (rebrand, dev checks)
```

## TODO

- [ ] Add automated GUI regression tests for the GTK and Qt interfaces
- [ ] Add integration tests for the tray helper, desktop bubble and VRM viewer lifecycle
- [ ] Polish small-screen and mobile layouts across all tabs, libraries and dialogs
- [ ] Add guided Spout2/PipeWire and OBS setup diagnostics
- [ ] Document custom LLM backends, MCP servers and movement setup
- [ ] Automate release changelogs and GitHub/AUR publishing
- [ ] Continue reducing idle CPU and RAM usage in the UI and viewer
- [ ] Keep GTK and Qt interfaces at full visual and behavioral parity
- [ ] Explore and build an Android version of Rosark

## Third-party components

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Bundled MIT-licensed:
three.js, @pixiv/three-vrm, and the VRM animation loader.
