// Package app is the server's start-up: flags, ~/.messenger/.env loading (MESSENGER_HOME), accounts, plugins
// and the HTTP server. A build's main package imports its plugins and calls Main (see main.go in the repo root).
package app

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"messenger/accounts"
	"messenger/agents"
	"messenger/network"
	"messenger/plugin"
	"messenger/projects"
	"messenger/store"
	"messenger/vmic"
	"messenger/voice"
	"messenger/web"
)

// Main runs the messenger server (or the `start` / `handoff` CLI) with the plugins imported by the build.
func Main() {
	if len(os.Args) > 1 && (os.Args[1] == "start" || os.Args[1] == "handoff") {
		// only the launch defaults: the agents it starts must not inherit the server's secrets
		loadDotEnv(filepath.Join(appHome(), ".env"), func(k string) bool { return strings.HasSuffix(k, "_DEFAULT_MODEL") })
		if err := projects.RunStartCLI(os.Args[2:], os.Args[1] == "handoff"); err != nil {
			fmt.Fprintln(os.Stderr, "pm "+os.Args[1]+":", err)
			os.Exit(1)
		}
		return
	}
	addr := flag.String("addr", "127.0.0.1:8787", "listen address (keep it on localhost)")
	home := appHome()
	dataDir := flag.String("data", filepath.Join(home, "data"), "directory for databases and sessions")
	tailnet := flag.Bool("tailnet", true, "accept requests for this machine's Tailscale names (*.ts.net), e.g. via tailscale serve; needs APP_PASSWORD")
	flag.Parse()

	loadDotEnv(filepath.Join(home, ".env"), nil)
	// without a login only this computer gets in: the Agents view is a shell
	if os.Getenv("APP_PASSWORD") == "" {
		if os.Getenv("PUBLIC_HOSTS") != "" {
			log.Printf("PUBLIC_HOSTS ignored: set APP_PASSWORD in .env to allow access from other devices")
		}
		*tailnet = false
	} else if web.SetPublicHosts(os.Getenv("PUBLIC_HOSTS")) > 0 {
		log.Printf("public hosts (Cloudflare Tunnel): %s", os.Getenv("PUBLIC_HOSTS"))
	}
	if err := os.MkdirAll(*dataDir, 0o700); err != nil {
		log.Fatal(err)
	}
	// the default mic a crashed run left on the virtual mic goes back (and again on shutdown)
	vmic.StateFile = filepath.Join(*dataDir, "vmic-input.txt")
	if prev := vmic.Recover(); prev != "" {
		log.Printf("voice: default microphone put back to %q (left switched by an earlier run)", prev)
	}
	defer vmic.Recover()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	keepAwake(ctx)

	st, err := store.Open(filepath.Join(*dataDir, "app.db"))
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	hub := network.NewHub()

	accts := accounts.New(ctx, *dataDir, st, hub)
	accts.LocalURL = localURL(*addr)
	if err := accts.Load(); err != nil {
		log.Fatalf("accounts: %v", err)
	}
	defer accts.CloseAll()

	auth := web.NewAuth(os.Getenv("APP_USER"), os.Getenv("APP_PASSWORD"), st)
	if auth.Enabled() {
		if auth.RequireUser() {
			log.Printf("auth: enabled (username + password)")
		} else {
			log.Printf("auth: enabled (password)")
		}
	} else {
		log.Printf("auth: disabled (set APP_PASSWORD in .env to require login)")
	}

	herdr := agents.NewHerdr()
	herdr.StartReaper(ctx)
	proj := projects.NewHandler(*dataDir, herdr, st)
	srv0 := &web.Server{
		Store:       st,
		Hub:         hub,
		Accts:       accts,
		Auth:        auth,
		Herdr:       herdr,
		Proj:        proj,
		DataDir:     *dataDir,
		MediaDir:    filepath.Join(*dataDir, "media"),
		Tailnet:     *tailnet,
		CLIToken:    web.LoadCLIToken(*dataDir),
		OAuthPublic: strings.TrimSpace(os.Getenv("GOOGLE_OAUTH_REDIRECT")),
	}
	srv0.Plugins = srv0.PluginHost(ctx, localURL(*addr))
	for _, m := range plugin.Modules() {
		if m.Start != nil {
			m.Start(srv0.Plugins)
		}
	}
	logBuild()
	handler := srv0.Routes()
	srv := &http.Server{Addr: *addr, Handler: handler}
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	log.Printf("messenger running at http://%s", *addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

// localURL is this server on loopback ("http://127.0.0.1:8787"), for OAuth sign-ins started on this computer.
// Sign-ins started from another device use GOOGLE_OAUTH_REDIRECT from .env (e.g.
// https://<public host>/api/gm/oauth/callback; plugin.Host.OAuthRedirectFor).
func localURL(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host == "" || host == "0.0.0.0" || host == "::" || host == "localhost" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port)
}

// logBuild says which plugins this build has.
func logBuild() {
	var nets, mods, asr []string
	for _, d := range network.Drivers() {
		nets = append(nets, d.ID)
	}
	for _, m := range plugin.Modules() {
		mods = append(mods, m.ID)
	}
	for _, p := range voice.Providers() {
		asr = append(asr, p.ID())
	}
	log.Printf("plugins: networks [%s], modules [%s], speech-to-text [%s]", strings.Join(nets, " "), strings.Join(mods, " "), strings.Join(asr, " "))
}

// appHome is the folder with this user's own things, kept apart from the source code:
// .env, data/ (sessions, tokens, message DB) and the built binary. $MESSENGER_HOME, else ~/.messenger.
func appHome() string {
	if h := os.Getenv("MESSENGER_HOME"); h != "" {
		return h
	}
	h, err := os.UserHomeDir()
	if err != nil {
		return "."
	}
	return filepath.Join(h, ".messenger")
}

// loadDotEnv reads KEY=VALUE lines from a file without overriding real env vars.
func loadDotEnv(path string, only func(key string) bool) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k, v = strings.TrimSpace(k), strings.Trim(strings.TrimSpace(v), `"'`)
		if only != nil && !only(k) {
			continue
		}
		if _, exists := os.LookupEnv(k); !exists {
			os.Setenv(k, v)
		}
	}
}
