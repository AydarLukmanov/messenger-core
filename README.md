# messenger

A local, single-binary web client for messaging networks, with views for coding agents ([herdr-core](https://github.com/herdrdev/herdr-core) terminals), projects and tasks, dictation and transcripts, and a local SQLite message store. The in-app **? Help** explains the UI.

Network integrations (WhatsApp, Telegram, Gmail, Zalo, …), extra workspace views (Google Drive, X, …), and additional speech-to-text providers are **compiled-in plugins** — separate Go modules that register themselves on import (like `database/sql` drivers). This repository contains only the core: **no network is included**, so the Messages view is empty until you build with a plugin.

## Install

The easy way: open a coding agent (Claude Code, Codex, Antigravity) in this folder and say *"Read INSTALL.md and set this app up for me"*. [INSTALL.md](INSTALL.md) lists every dependency, required and optional.

## Run

Needs Go, Node and a C compiler.

```sh
mkdir -p ~/.messenger && cp .env.example ~/.messenger/.env   # settings and secrets; see the comments inside
make run      # builds the UI and the binary into ~/.messenger, then starts it on http://127.0.0.1:8787
```

`make build` only builds · `make dev` serves the UI with hot reload on :5173 against the running server · `make check` runs Go tests and the TypeScript check.
Flags: `-addr`, `-data`, `-tailnet=false`. Personal build settings (`SIGN_ID`, `SIGN_IDENT`, `GO_MAIN`) go in `~/.messenger/build.mk`.

**Your data lives outside the repo**, in `~/.messenger` (or `$MESSENGER_HOME`): the binary, `.env` and `data/` (sessions, tokens, the message database).
Treat `data/` like a password.

## Builds with plugins

Create a small Go module that imports `messenger/app` and the plugin modules you want, with a `go.work` pointing at `messenger` and each plugin directory:

```go
package main

import (
	"messenger/app"

	_ "example.com/messenger-plugin-telegram"
	_ "example.com/messenger-plugin-whatsapp"
)

func main() { app.Main() }
```

Point `GO_MAIN` at that directory (either on the command line `make build GO_MAIN=/path/to/my-build` or in `~/.messenger/build.mk`):

```make
GO_MAIN = /path/to/my-build
```

`make build` runs Vite with `GO_MAIN` set (so any plugin module in `go.work` that has a `web/index.tsx` is automatically bundled into the UI) and then builds the Go binary from `$(GO_MAIN)`.

## Writing a plugin

A plugin is a standalone Go module that depends on `messenger` and registers itself in `init()`:

- **Network plugin** (`network/registry.go`, `network/client.go`, `network/account.go`): call `network.Register(network.Driver{...})`. Implement `network.Client` plus any optional capabilities (`StatusReporter`, `Carder`, `Actor`, `QRCoder`, `Configurable`, `Reconnecter`, `Disconnecter`, `ImageSender`, `FileSender`, `VoiceSender`, `Reactor`, `Editor`, `Deleter`, `Forwarder`, `ChatManager`, `StickerSource`, `Emailer`, `ContactSource`, `ChatInfoSource`, `MentionHandler`, `MentionResolver`, `PersonChecker`, …).
- **HTTP routes & background work** (`plugin/plugin.go`): call `plugin.Register(plugin.Module{ID, Start, Routes, Public})`. `Routes` are behind the app login; `Public` are unauthenticated (e.g. OAuth callbacks).
- **Speech-to-text provider** (`voice/asr.go`): call `voice.RegisterProvider(p)` implementing `voice.Provider` (`Dictate`, `TranscribeClip`, `TranscribeFile`). Gemini (`voice/gemini.go`) is built into core as the default.
- **Optional UI** (`web/src/core/plugins.ts`): add `web/index.tsx` in the plugin module calling `registerPlugin({ id, views, settings, chatHeader, chatRowBadges, chatRowPreviewPrefix, usageSections })`. Core helpers are importable via `@messenger/*`.

## Access from other devices

The server listens on 127.0.0.1. For the phone: `tailscale serve --bg --http 8787 http://127.0.0.1:8787` (tailnet only).
A public tunnel needs its host in `PUBLIC_HOSTS`. Both need `APP_PASSWORD`; without it only this computer gets in, because the Agents view is a shell.
Google sign-in returns to 127.0.0.1 unless `GOOGLE_OAUTH_REDIRECT` points at the public URL (a *Web application* OAuth client with both redirect URIs).

## Optional pieces

- **Agents view**: herdr-core running (Herdr.app or `hc server start`); `HERDR_CORE_SOCKET` overrides the socket.
- **🎤 virtual mic**: macOS `brew install --cask blackhole-2ch` and `brew install switchaudio-osx`; Windows VB-Audio Virtual Cable; Linux uses `pactl`. `VOICE_DEVICE` picks another device.
- **`msg` CLI** (installed to `~/.local/bin` by `make build`): agents read your messages and queue replies you approve; `msg help`.
