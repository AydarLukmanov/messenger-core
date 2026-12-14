# UI: web/ (Vite) -> web/dist, embedded into the Go binary.
# The repo holds only source code. Your own things live in APP_HOME (default ~/.messenger):
# the built binary, .env and data/ (sessions, tokens, message DB).
.PHONY: build run dev check

APP_HOME ?= $(if $(MESSENGER_HOME),$(MESSENGER_HOME),$(HOME)/.messenger)
BIN_DIR ?= $(HOME)/.local/bin
GO_MAIN ?= .
# optional personal build settings (e.g. SIGN_ID, SIGN_IDENT, GO_MAIN), kept out of the repo
-include $(APP_HOME)/build.mk

build:
	cd web && npm install --no-audit --no-fund --silent && GO_MAIN="$(abspath $(GO_MAIN))" npm run build
	mkdir -p "$(APP_HOME)" && chmod 700 "$(APP_HOME)"
	cd "$(GO_MAIN)" && go build -o "$(APP_HOME)/messenger" .
	@# msg: read-only CLI over data/app.db for agents and shells (cmd/msg)
	mkdir -p "$(BIN_DIR)"
	go build -o "$(BIN_DIR)/msg" ./cmd/msg
	@# pm-handoff: agent-to-agent task handoff CLI, installed beside msg
	printf '#!/bin/sh\nexec "%s/messenger" handoff "$$@"\n' "$(APP_HOME)" > "$(BIN_DIR)/pm-handoff" && chmod +x "$(BIN_DIR)/pm-handoff"
	@# pm-start: start an agent on a task with a launch preset (pm start forwards here)
	printf '#!/bin/sh\nexec "%s/messenger" start "$$@"\n' "$(APP_HOME)" > "$(BIN_DIR)/pm-start" && chmod +x "$(BIN_DIR)/pm-start"
	@# stable signature (macOS): permissions such as the microphone survive rebuilds; skipped if no identity
	-codesign -f -s "$(SIGN_ID)" -i "$(SIGN_IDENT)" "$(APP_HOME)/messenger" 2>/dev/null

# a codesigning identity in the login keychain (security find-identity -v -p codesigning)
SIGN_ID ?= Apple Development
SIGN_IDENT ?= local.messenger

run: build
	"$(APP_HOME)/messenger"

# UI with hot reload on http://localhost:5173, using the running server's API
dev:
	cd web && GO_MAIN="$(abspath $(GO_MAIN))" npm run dev

check:
	go vet ./... && go test ./...
	cd web && npm run check
