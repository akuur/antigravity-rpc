# antigravity-rpc

Unofficial **Discord Rich Presence** for Google Antigravity on Linux — for the Antigravity 2.0 desktop hub and the Antigravity IDE.

```
Playing Antigravity
Antigravity 2.0 · Gemini 4 Carbon (High)
Building with agents
▶ 1:26:10
```

> Not affiliated with Google. "Antigravity" and "Gemini" are trademarks of Google.
> The Discord application name shown in the "Playing …" line comes from *your* Discord
> Developer application, not from this project.

## Features

- Detects the Antigravity hub (`/opt/Antigravity/antigravity-app` / `/opt/Antigravity/antigravity`) and Antigravity IDE
  (`/opt/antigravity-ide/antigravity-ide`), reporting only the main process and ignoring
  Electron `--type=` helpers and `--import=` Node sidecars.
- Shows the selected model and an elapsed timer; while an agent is working it can switch to
  the agent's own runtime.
- Zero npm dependencies: speaks the Discord IPC protocol directly over the local socket.
- All visible text, images and timers are editable in one JSON file, hot-reloaded.
- Reconnects automatically when Discord starts, restarts or drops the connection.
- Optional systemd user service; no root required.

## Requirements

- Linux with `/proc` (tested on Arch Linux, KDE Wayland).
- Node.js **>= 22.5** (`node:sqlite` is used to read the agent state).
- Discord **desktop** app running (the browser version has no IPC socket).
- Antigravity 2.0 and/or Antigravity IDE installed.

## Install

```bash
git clone https://github.com/akuur/antigravity-rpc.git
cd antigravity-rpc
./install.sh
```

The script installs to `~/.local/share/antigravity-rpc`, `~/.local/bin/antigravity-rpc`,
`~/.config/antigravity-rpc/config.json` and a systemd user unit. Use
`./install.sh --dry-run` to preview, or `--no-service` to skip systemd.

### 1. Discord Application ID

Rich Presence needs a Discord application. **A fresh install works without any setup:**
`discord.appId` can stay empty, and the daemon falls back to the project's shared application
ID (`1577048677141192757`, application name *Antigravity RPC*). The "Playing …" card appears
immediately.

An application ID is a public identifier, not a credential — sharing it is standard for
presence tools (VSCord does the same). Things to know:

- The app owner controls the displayed **name and icon**; the owner must upload Art Assets.
- If the app is deleted, presence breaks for everyone using that ID.
- To use your own application instead, create one at
  <https://discord.com/developers/applications> and put its ID in
  `~/.config/antigravity-rpc/config.json`:

```json
{ "discord": { "appId": "1234567890123456789" } }
```

- To disable the shared fallback and stay offline, set:

```json
{ "discord": { "useSharedAppId": false } }
```

The daemon reloads the config automatically; no restart needed.
Check `journalctl --user -u antigravity-rpc -f`.

### 2. Text

```json
"targets": {
  "antigravity": {
    "details": "Antigravity 2.0 · {model}",
    "state": "Idle",
    "detailsRunning": "Antigravity 2.0 · {model}",
    "stateRunning": "Agent working ({agent})",
    "timestampWhenRunning": "agent-start"
  }
}
```

Placeholders: `{model}`, `{agent}`, `{uptime}`, `{pid}`, `{app}`, `{target}`.
`details` is the upper line, `state` the lower one (128 chars each).

Other useful keys:

| Key | Meaning |
| --- | --- |
| `pollIntervalMs` | process check interval (default 5000) |
| `timestampMode` | `process-start`, `daemon-start` or `none` |
| `activityType` | `0` Playing, `2` Listening, `3` Watching |
| `showWhenIdle` | keep presence visible when Antigravity is closed |
| `priority` | which target wins if several are running |
| `discord.useSharedAppId` | fall back to the project's app ID when `appId` is empty (default true) |
| `agent.useBundledModelNames` | use the bundled id table (default true) |
| `targets.<n>.enabled` | disable a target |
| `targets.<n>.executable` | exact binary path to detect |
| `targets.<n>.matchSubstring` | fallback for wrappers/relocated installs |

### 3. Images

Upload a PNG (512×512+) under **Rich Presence → Art Assets** in the Developer Portal,
then reference the asset key:

```json
{ "discord": { "largeImageKey": "agy", "largeImageText": "Antigravity" } }
```

Without assets Discord falls back to the application icon. `*Text` fields are ignored
unless the matching `*ImageKey` is set.

## Models and thinking depth

Antigravity stores the selection only as an opaque id
(`~/.gemini/antigravity/antigravity_state.pbtxt` → `MODEL_PLACEHOLDER_M532`), and **every
model + thinking-depth combination is a separate id**:

| Selection | Id |
| --- | --- |
| Gemini 4 Carbon (Medium) | `M437` |
| Gemini 4 Carbon (High) | `M427` |
| Gemini 4 Argon (Medium) | `M418` |
| Orchestrator | `M537` |

There is an alias table inside Antigravity's binary, but it merges different families
(e.g. Carbon and Argon → `M417`), so it must never be used to infer names.

The repo ships `models.bundled.json` with the ids discovered on Antigravity 2.36.0, so
common selections work out of the box. Your own mappings always win, and you can turn the
bundled table off with `"useBundledModelNames": false`.

To add or correct a selection:

```bash
antigravity-rpc --learn          # switch models; each new selection is asked once
antigravity-rpc --map-model "Gemini 4 Carbon (High)"
```

Mappings live in `agent.modelNames` and survive restarts. Unmapped selections are hidden
(true text still fine) and logged once; set `"showUnknownModel": true` to display the raw id.
Orchestrator variants (Neon/Carbon/Argon) are not distinguishable locally — Antigravity
persists all of them as the same id.

## Agent runtime

When the hub's local database (`~/.gemini/antigravity/conversation_summaries.db`) reports an
actively running conversation (`CASCADE_RUN_STATUS_RUNNING` / `CASCADE_RUN_STATUS_BUSY`), the
daemon switches to `detailsRunning`/`stateRunning` and moves the timer to the agent's start
time. When no conversation is running (`CASCADE_RUN_STATUS_IDLE`), it switches back to `Idle`
(`details`/`state`). Stale rows from previous sessions and killed conversations are ignored.
If the database is locked, the last known state is kept for `agent.staleSeconds`.

This depends on Antigravity's own bookkeeping and may vary between versions.

## Commands

```bash
antigravity-rpc              # run in foreground
antigravity-rpc --status     # detection, model, agent state, payload
antigravity-rpc --learn      # interactive model-id mapping
antigravity-rpc --map-model "Name"
antigravity-rpc --verbose
systemctl --user restart antigravity-rpc
journalctl --user -u antigravity-rpc -n 50 --no-pager
```

## How it works

1. Scans `/proc/*/cmdline` every few seconds, keeps main processes only.
2. Reads the selected model id and agent state from Antigravity's local files (read-only).
3. Opens the Discord IPC unix socket (`$XDG_RUNTIME_DIR/discord-ipc-0`), performs the
   handshake and sends `SET_ACTIVITY`.
4. Clears the activity when Antigravity exits and reconnects if Discord restarts.

Safety notes: only sockets owned by your uid are used; incoming frames are capped at 1 MB;
nothing is sent anywhere except the local Discord socket; no command execution, no secrets
stored.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `discord.appId is empty` | set `discord.appId` in the config |
| `Invalid Client ID` | wrong app id; copy the Application ID, not the OAuth client secret |
| `Waiting for the Discord desktop app` | start Discord; the daemon retries by itself |
| Model missing in Discord | that id is not in the bundled table; run `--map-model`/`--learn` |
| Nothing detected | check paths in `targets`; run `antigravity-rpc --status` |
| Presence visible only to you | Discord → Settings → Activity Privacy |

## Uninstall

```bash
systemctl --user disable --now antigravity-rpc
rm -rf ~/.local/share/antigravity-rpc ~/.config/antigravity-rpc
rm -f ~/.local/bin/antigravity-rpc ~/.config/systemd/user/antigravity-rpc.service
```

## License

MIT. See [LICENSE](LICENSE).
