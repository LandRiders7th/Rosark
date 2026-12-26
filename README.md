<p align="center">
  <img src="share/icons/hicolor/256x256/apps/io.github.rosark.Rosark.png" alt="Rosark logo" width="200">
</p>

# Rosark

A local desktop control center for AI models, tools, MCP servers, chat and VRM
avatars.

The project is entirely self-contained in this folder:

- **`aistack-gtk`** — GTK 4 / libadwaita app: Chat, Settings, Sessions,
  Libraries (avatars, wardrobe, movements), Tools and MCP control.
- **`aistack-tray`** — system tray helper with quick actions and a voice meter.
- **`aistack`** — CLI companion (`aistack status`, `aistack up`, `aistack doctor`, …).
- **`vrm-viewer`** — Electron renderer for VRM avatars with a chatbox, TTS,
  desktop mode, selfie awareness and optional Spout2/PipeWire output for OBS.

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
./src/aistack-gtk/aistack-gtk      # GUI
./src/aistack/aistack --help       # CLI
./src/aistack-tray/aistack-tray    # tray helper
```

Or install menu entries and command symlinks into `~/.local`:

```bash
./install.sh          # symlinks this checkout (recommended for development)
./install.sh --copy   # copies files instead (self-contained install)
./uninstall.sh        # removes the links/files, keeps your settings
```

## Configuration

Settings live in `~/.config/aistack/` (`config.json`, `avatar-chat.json`,
`sessions/`, optional API keys). Nothing in that folder is part of this
repository, so your keys and chats are never committed.

## Repository layout

```
src/
  aistack/            CLI (bash)
  aistack-gtk/        GTK 4 / libadwaita desktop app (Python)
  aistack-tray/       tray helper (Python + Gtk)
  vrm-viewer/         Electron VRM viewer (JS, HTML, CSS, three.js, VRMA clips)
share/
  applications/       .desktop entries
  icons/              app, tray and symbolic action icons
docs/                 CLI reference
scripts/              helper scripts (rebrand, dev checks)
```

## Renaming the app and changing the icon

You can rebrand at any time; nothing is published until you push to GitHub.

- The display name (“Rosark”) and app ID (`io.github.rosark.Rosark`) are
  used in the desktop entry, scripts and icon filenames. The helper
  `scripts/rebrand.sh` updates all of them in one go:

  ```bash
  ./scripts/rebrand.sh --name "My App" --app-id "com.example.MyApp"
  ```

- App icon: replace `share/icons/hicolor/scalable/apps/io.github.rosark.Rosark.svg`
  and the matching PNG sizes under `share/icons/hicolor/*x*/apps/`, keeping the
  app ID in the filename (if you renamed the app ID, rename these files to
  match). Tray icon: `share/icons/hicolor/64x64/apps/rosark-tray.png`.
- The repository name on GitHub can be changed at any time in
  **Settings → General**, and the local folder name is free too.

## Publishing to GitHub

This folder is already a local git repository with an initial commit; you can
rename both the folder and the GitHub repository at any time before or after
publishing.

1. Create an empty repository on GitHub. Choose **Private** first while you
   check everything, then switch it to public later in **Settings → General →
   Danger Zone**.
2. Point this checkout at it and push (replace `<you>/<repo>`):

   ```bash
   git remote add origin https://github.com/<you>/<repo>.git
   # or: git remote add origin git@github.com:<you>/<repo>.git
   git push -u origin main
   ```

   With the GitHub CLI installed, `gh repo create <repo> --private --source=. --push`
   does both steps. HTTPS pushes ask for a personal access token; SSH pushes
   need your SSH key added to GitHub.
3. Review the repo on GitHub (files, README, icon). Rename the repository in
   **Settings → General → Repository name** whenever you like; GitHub keeps
   redirects from the old name.

Never commit `~/.config/aistack` — it holds API keys, settings, sessions and
chat history. The included `.gitignore` already excludes local runtime data.

## Third-party components

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Bundled MIT-licensed:
three.js, @pixiv/three-vrm, and the VRMA motion clips (Amica).
