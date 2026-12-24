# Rosark (`aistack`)

One command to control **OpenCode**, **LM Studio** and **Hermes** together.

Installed at: `~/.local/bin/aistack` (already on your `PATH`)
Desktop entry: “Rosark” in your app menu (runs `aistack-gtk`; the hidden
“Rosark (terminal)” entry runs `aistack menu`)

## Quick use

```bash
aistack status          # unified table: GUI / service / endpoint / model
aistack status --watch  # live refresh every 2s
aistack up              # start all services + open all GUI apps
aistack down            # close all GUI apps + stop all services
aistack menu            # interactive whiptail menu
```

## Granular control

Components: `opencode`, `lmstudio`, `hermes` (aliases: `oc`, `lm`, `lms`, `her`), or `all`.

```bash
aistack start   lmstudio
aistack stop    hermes
aistack restart opencode
aistack ui      hermes      # open just the desktop app
aistack close   lmstudio    # close just the desktop app
```

## Models

```bash
aistack models                              # loaded + available models, endpoints
aistack load openai/gpt-oss-20b@mxfp4       # load an LM Studio model
aistack load qwen/qwen3.5-9b -c 8192        # extra `lms load` flags pass through
aistack unload                              # unload all LM Studio models
```

## Logs & health

```bash
aistack logs opencode       # ~/.local/share/opencode/log/opencode.log
aistack logs lmstudio -f    # latest ~/.lmstudio/server-logs/*/*.log
aistack logs hermes -f      # hermes gateway log
aistack doctor              # binaries, ports, API keys, disk
```

## What it actually runs

| Component | GUI app        | Backend service                  | Endpoint                |
|-----------|----------------|----------------------------------|-------------------------|
| OpenCode  | `opencode-desktop` | `opencode service start`     | `http://127.0.0.1:<dynamic>` |
| LM Studio | `lm-studio`    | `lms server start`               | `http://127.0.0.1:1111`    |
| Hermes    | `hermes-desktop` | `hermes --profile default gateway run` | `http://127.0.0.1:18434` |

`hermes gateway run` also supervises Hermes' bundled `llama-server`, which is why
port `18434` comes and goes with the gateway.

## Notes

- **Status is live**: it probes real ports/HTTP, not just process names.
  LM Studio returns `HTTP 401` without a token — that still counts as “up”.
- **`aistack down` / `aistack close opencode` will close the OpenCode desktop app**
  you are running this agent in. Use granular commands if you only want to stop
  something else.
- Environment overrides: `LM_PORT`, `HERMES_PORT`, `HERMES_PROFILE`,
  `HERMES_KEY_FILE`, `LM_HOST`, `HERMES_HOST`.
- Hermes' configured `base_url` in `~/.hermes/config.yaml` points at
  `127.0.0.1:38197/v1`, but the running bundled server listens on `18434`. If
  Hermes inference misbehaves, that mismatch is the first thing to check.

## System tray & autostart

- `aistack tray start|stop|status` — spawns the tray helper
  (`~/.local/bin/aistack-tray`, libayatana AppIndicator).
- The tray menu offers: **Show Rosark**, **Hide window**, **Open app** submenu,
  **Start/Stop/Restart all services**, **Start at login** (checkable),
  **Minimize to tray** (checkable), **Quit Rosark**.
- The GTK window hides to the tray on close when **Minimize to tray** is enabled
  (default) — closing the window never kills the stack, just hides it.
- Autostart: `aistack autostart on|off|status` writes/removes
  `~/.config/autostart/aistack.desktop` (launches the app with `--minimized`).
  The GTK **Preferences → Appearance → Theme** / Stack **Preferences** group has
  matching switches (wired to the same config keys).

## Themes & appearance

- GTK app exposes **Theme** (System / Light / Dark / Custom) with accent choice
  (Blue, Teal, Green, Yellow, Orange, Red, Pink, Purple, Slate) via a dialog.
- Light/dark are applied through libadwaita (`Adw.StyleManager.set_color_scheme`),
  so surfaces/popovers always stay readable.
- Custom themes override surfaces/colors via injected CSS.
- If text ends up unreadable, set Theme → Dark (or Custom) and pick an accent.

## Chat, models & routing

- Chat tab: pick a model or **Auto** (best fit), task hint (Auto/General/Code/
  Quick/Reasoning/Vision), stop button, streaming responses.
- Task routing: code → GPT-OSS 20B; quick → small fast models (LFM2.5 1.2B);
  reasoning/general → Hermes 35B (when running); vision → vision-capable model.
- Explicit model selection always wins; `Auto` re-routes per prompt.
- **Avatar**: chat can show the VRM avatar (from
  the avatar folders (`~/OBS-Media/Avatars`, `~/.local/share/aistack/avatars`)
  with a thumbnail) in
  message bubbles; **Avatar (window)** opens a separate resizable/movable avatar
  window.

## Configuration

`~/.config/aistack/config.json`:

```json
{
  "minimize_to_tray": true,
  "autostart": false,
  "default_task": "auto",
  "system_prompt": "…",
  "temperature": 0.7,
  "max_tokens": 1024,
  "theme": "system",
  "accent": "blue",
  "avatar_path": "~/OBS-Media/Avatars/AvatarSample_B.vrm",
  "avatar_in_chat": false
}
```

`aistack config get|set <key> <json-value>`.

## Ideas / extensions

- systemd --user units for `lmstudio`/`hermes` to auto-start at login.
- A tiny web dashboard (`aistack serve`) if you want browser-based control.
- A single OpenAI-compatible gateway that routes to whichever backend is loaded.
