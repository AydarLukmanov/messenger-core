# Install messenger: instructions for a coding agent

You are a coding agent (Claude Code, Codex, Antigravity, …) setting this app up on the user's computer. Follow the steps in order and check each one before going on.

**For the person reading this:** clone the repo, open your coding agent in the folder and say: *"Read INSTALL.md and set this app up for me."*

## Know before you start

- This repo is the **core**: the web app, message store, agent terminals, projects and dictation. **No messaging network is included.** WhatsApp, Telegram, Gmail and so on are separate plugins; without one the Messages view stays empty. Say this to the user up front. To write a plugin, see "Writing a plugin" in [README.md](README.md).
- It runs on macOS (tested) and should run on Linux. Windows is untested.
- The Agents view is a **shell on this computer**. Keep the server on 127.0.0.1. Other devices only get in when `APP_PASSWORD` is set (step 5).
- Ask the user before installing system packages, and let them do every sign-in and type every key or password themselves. Never print or commit `~/.messenger/.env` or `~/.messenger/data/`.
- Skip what is already installed. If an install command below no longer works, use the tool's official docs.

## 1. Required: build tools

| Tool | Why | Check |
|---|---|---|
| Go (version in `go.mod`) | server | `go version` |
| Node.js 22.12+ and npm | web UI build | `node --version` |
| A C compiler | SQLite and audio use cgo | `cc --version` |
| git, make | | `git --version && make --version` |

macOS: `xcode-select --install`, then `brew install go node`. Linux: the distribution's `build-essential` (or equivalent), plus current Go and Node from their official sites when the packaged ones are too old.

## 2. Build and start

```sh
mkdir -p ~/.messenger && chmod 700 ~/.messenger
[ -f ~/.messenger/.env ] || cp .env.example ~/.messenger/.env
chmod 600 ~/.messenger/.env
make build     # UI + server into ~/.messenger, the msg CLI into ~/.local/bin
~/.messenger/messenger
```

On macOS a `codesign` error at the end of the build is harmless (no signing identity); `make` ignores it.

Check, in a second shell: `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/` prints `200` (`303` once a password is set). The log has a `plugins: …` line; a core build shows `networks []`.

Make sure `~/.local/bin` is on the user's `PATH`.

## 3. Agents view: herdr-core and the agent CLIs

[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) runs the terminals that agents live in. Without it the Agents view and starting agents don't work; the rest does.

```sh
curl -fsSL https://releases.herdr.dev/core/install.sh | sh
hc server start
hc server status
```

The app looks for the socket in `~/.local/state/herdr-core/default/default.sock`; `HERDR_CORE_SOCKET` in `.env` overrides it.

Then install the agent CLIs the user wants. One is enough; each needs the user's own account.

| Agent | Command | Install (macOS, Linux) | Sign in |
|---|---|---|---|
| Claude Code | `claude` | `curl -fsSL https://claude.ai/install.sh \| bash` ([docs](https://code.claude.com/docs/en/setup)) | user runs `claude` |
| Codex CLI | `codex` | `npm install -g @openai/codex` ([docs](https://github.com/openai/codex)) | user runs `codex` |
| Antigravity CLI | `agy` | see the [official install page](https://antigravity.google/docs/cli/install) | user runs `agy` |

Claude Code is also what "What next?" and the default "Sort it out" for dictated tasks call (`claude -p`).

Check: `hc run --bg --name hello claude` (or `codex`, `agy`), then open http://127.0.0.1:8787/agents: the terminal is listed. Remove it with `hc kill hello`. If `hc` can't find a CLI that your shell finds, run `hc server restart --fresh` **only after asking the user**, as it affects running terminals.

## 4. Optional pieces

Offer these; install only what the user wants.

| Feature | Needs |
|---|---|
| Dictation and voice transcripts | a Gemini API key from Google AI Studio, entered by the user in Settings → Voice & transcription (or `GEMINI_API_KEY` in `.env`), and `ffmpeg` |
| Virtual microphone | macOS: `brew install --cask blackhole-2ch` and `brew install switchaudio-osx`; Linux: `pactl` |
| Plan limits in Subscriptions | the `codexbar` CLI on `PATH`, or its path as `CODEXBAR` in `.env` |
| DeepSeek for sorting dictated tasks | `DEEPSEEK_API_KEY` in `.env` |
| Projects view | the `pm` CLI, which owns `~/projects/projects.db`. **It is not published yet**, so on a fresh install this view can't list or create tasks. Don't substitute another program named `pm`. |

Restart the server after changing `.env`.

## 5. Optional: use it from a phone

1. The user sets a strong `APP_PASSWORD` in `~/.messenger/.env`. Without it the server refuses Tailscale and public host names.
2. Install Tailscale on both devices, then: `tailscale serve --bg --http 8787 http://127.0.0.1:8787`.
3. Open `http://<machine>.<tailnet>.ts.net:8787` on the phone and sign in.

Never use `tailscale funnel` or bind the server to a public address.

## 6. Optional: start at login

**macOS**: write `~/Library/LaunchAgents/local.messenger.plist` with the user's real home path, then `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.messenger.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.messenger</string>
  <key>ProgramArguments</key><array><string>/Users/NAME/.messenger/messenger</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/NAME/.messenger/data/messenger.log</string>
  <key>StandardErrorPath</key><string>/Users/NAME/.messenger/data/messenger.log</string>
</dict></plist>
```

Create `~/.messenger/data` first, and stop the copy from step 2: both use port 8787.

**Linux**: a systemd user service with `ExecStart=%h/.messenger/messenger` and `Restart=always`, then `systemctl --user enable --now messenger`.

## 7. Finish

Run `make check` (Go tests and the TypeScript check). Then tell the user the address, which optional pieces are on, what still needs their sign-in or key, and that networks need plugins.

To update later: `git pull && make build`, then restart the server.
