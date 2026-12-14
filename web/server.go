// HTTP server wiring: embeds the built UI, registers all API and public routes, and handles SSE events.
package web

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"messenger/accounts"
	"messenger/agents"
	"messenger/network"
	"messenger/plugin"
	"messenger/projects"
	"messenger/store"
	"messenger/voice"
)

// statusUpstream answers errors from the networks and other services. Not 502: Cloudflare (the
// public tunnel) replaces an origin's 502 with its own HTML error page, hiding the real message.
const statusUpstream = 424 // http.StatusFailedDependency

//go:embed all:dist
var webFS embed.FS

type Server struct {
	Store       *store.Store
	Hub         *network.Hub
	Accts       *accounts.Accounts
	Auth        *Auth
	Herdr       *agents.Herdr     // Agents view: the local herdr-core (Herdr.app) socket (agents/)
	Proj        *projects.Handler // Projects view, task runs, What next? (projects/)
	Plugins     *plugin.Host      // lent to the plugins' routes (plugin/)
	DataDir     string            // root data dir (~/.messenger/data)
	MediaDir    string            // downloaded media cache
	CLIToken    string            // lets the msg CLI ask for a file download (cli_token.go)
	Tailnet     bool              // also accept requests from devices on the Tailscale tailnet
	OAuthPublic string            // Google sign-in callback for non-local browsers (GOOGLE_OAUTH_REDIRECT), "" = loopback only
}

// oauthRedirectFor picks where Google sends the browser back: the public callback when the sign-in was
// started from another device (phone via tunnel/tailnet), "" (the loopback default) when started on this Mac.
func (s *Server) oauthRedirectFor(r *http.Request) string {
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	switch strings.ToLower(strings.Trim(host, "[]")) {
	case "localhost", "127.0.0.1", "::1":
		return ""
	}
	return s.OAuthPublic
}

func (s *Server) Routes() http.Handler {
	static, _ := fs.Sub(webFS, "dist")
	files := spa(static, http.FileServerFS(static))
	if s.Auth.Enabled() {
		files = noStore(files)
	}
	files = cacheAssets(static, files) // hashed JS/CSS: long cache + gzip (static.go)
	files = noFraming(files)

	// Protected app: SPA, JS/CSS bundles, and all API routes. Never reached without a valid session.
	appMux := http.NewServeMux()
	appMux.Handle("GET /", files)
	appMux.HandleFunc("GET /api/status", s.status)
	appMux.HandleFunc("POST /api/accounts", s.addAccount)
	appMux.HandleFunc("POST /api/accounts/{acct}/remove", s.removeAccount)
	appMux.HandleFunc("POST /api/accounts/{acct}/reconnect", s.reconnectAccount)  // reconnect.go
	appMux.HandleFunc("POST /api/accounts/{acct}/action/{name}", s.accountAction) // sign-in steps of the plugins' cards (accounts.go)
	appMux.HandleFunc("GET /api/accounts/{acct}/qr.png", s.accountQR)
	appMux.HandleFunc("POST /api/accounts/{acct}/settings", s.accountSettings)
	appMux.HandleFunc("GET /api/spaces", s.spaces)
	appMux.HandleFunc("POST /api/spaces", s.spaces)
	appMux.HandleFunc("GET /api/chats", s.chats)
	appMux.HandleFunc("GET /api/chats/{id}", s.chat)
	appMux.HandleFunc("GET /api/chats/{id}/messages", s.messages)
	appMux.HandleFunc("GET /api/chats/{id}/topics", s.topics)
	appMux.HandleFunc("POST /api/chats/{id}/read", s.markRead)
	appMux.HandleFunc("POST /api/chats/{id}/unread", s.markUnread)
	appMux.HandleFunc("POST /api/chats/{id}/manage", s.manageChat) // chatactions.go
	appMux.HandleFunc("POST /api/chats/{id}/send", s.send)
	appMux.HandleFunc("GET /api/chats/{id}/messages/{mid}/media", s.media)
	appMux.HandleFunc("GET /api/chats/{id}/messages/{mid}/mediainfo", s.mediaInfo)
	appMux.HandleFunc("GET /api/linkpreview", s.linkPreview)
	appMux.HandleFunc("GET /api/linkpreview/image", s.linkPreviewImage)
	appMux.HandleFunc("GET /api/chats/{id}/messages/{mid}/email", s.emailHTML)
	appMux.HandleFunc("GET /api/chats/{id}/messages/{mid}/cid/{cid}", s.emailCID)
	appMux.HandleFunc("POST /api/chats/{id}/messages/{mid}/edit", s.editMessage)
	appMux.HandleFunc("POST /api/chats/{id}/messages/{mid}/react", s.react)
	appMux.HandleFunc("GET /api/chats/{id}/stickers", s.stickers)
	appMux.HandleFunc("GET /api/chats/{id}/stickers/{sid}", s.stickerImage)
	appMux.HandleFunc("POST /api/chats/{id}/sticker", s.sendSticker)
	appMux.HandleFunc("GET /api/events", s.events)
	appMux.HandleFunc("GET /api/interactions", s.getInteractions)
	appMux.HandleFunc("POST /api/interactions", s.postInteractions)
	appMux.HandleFunc("GET /api/places", s.getPlaces)
	appMux.Handle("GET /api/usage/{provider}", noStore(http.HandlerFunc(agentUsage)))
	if s.Proj != nil {
		s.Proj.RegisterRoutes(appMux)
	}
	s.medicationRoutes(appMux)
	appMux.HandleFunc("GET /api/chats/{id}/lastvisit", s.getLastVisit)
	s.contactRoutes(appMux)   // new chat, contacts, chat info, new email (contacts.go)
	s.msgActionRoutes(appMux) // delete / forward messages (message_actions.go)
	s.emailRoutes(appMux)     // email cards, reply / reply all / forward, labels, stars (email_threads.go)
	appMux.HandleFunc("GET /api/stream", s.stream)
	appMux.HandleFunc("GET /api/timeline", s.timeline)
	s.searchRoutes(appMux)  // /api/search, /api/presence, /api/mentions (search.go)
	s.chatNavRoutes(appMux) // pinned messages, mentions, jump to date, polls (chatnav.go)
	(&agents.Handler{
		Herdr:             s.Herdr,
		Store:             s.Store,
		RecordAgentAction: s.recordAgentAction,
		AppendInteraction: s.appendInteraction,
		DeviceOf:          deviceOf,
		OnTaskResume:      projects.RecordTaskRun,
	}).RegisterRoutes(appMux)
	(&voice.Handler{
		Store:       s.Store,
		Herdr:       s.Herdr,
		DataDir:     s.DataDir,
		MediaPath:   s.mediaPath,
		EnsureMedia: s.ensureMedia,
	}).RegisterRoutes(appMux)
	s.outgoingRoutes(appMux)                                        // outgoing.go: agent-written messages waiting for approval
	appMux.HandleFunc("GET /api/downloads/{name}", s.serveDownload) // downloads.go: files in data/downloads

	// Public router: only login/logout routes are exposed without a session.
	root := http.NewServeMux()
	root.HandleFunc("GET /login", s.Auth.loginPage)
	root.HandleFunc("POST /login", s.Auth.loginSubmit)
	root.HandleFunc("POST /logout", s.Auth.logout)
	root.HandleFunc("GET /api/cli/media", s.cliMedia)                             // msg CLI, bearer token from data/cli-token (cli_token.go)
	root.HandleFunc("POST /api/cli/outgoing", s.cliOutgoing)                      // msg send: queue only, the user approves in the app (outgoing.go)
	root.HandleFunc("POST /api/cli/outgoing/{oid}/discard", s.cliOutgoingDiscard) // msg discard: take back a waiting one
	root.HandleFunc("POST /api/cli/outgoing/{oid}/edit", s.cliOutgoingEdit)       // msg edit: rewrite a waiting one (still not sent)
	routePWA(root, static)                                                        // manifest, icons, service worker: public (pwa.go)
	// Plugins: their routes behind the login, and public ones (OAuth callbacks: the browser may come back
	// without the session cookie, e.g. to 127.0.0.1 after a sign-in started on the tunnel address).
	if s.Plugins != nil {
		for _, m := range plugin.Modules() {
			if m.Routes != nil {
				m.Routes(appMux, s.Plugins)
			}
			if m.Public != nil {
				m.Public(root, s.Plugins)
			}
		}
	}
	root.Handle("/", s.Auth.Require(s.recordCommands(appMux)))
	return localOnly(root, s.Tailnet)
}

// spa serves index.html for app URLs that aren't files (/chat/…, /stream, /agents/…, plugin views; see web/src/core/router.ts),
// so reloading the page keeps what was on screen.
func spa(static fs.FS, files http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(r.URL.Path, "/")
		if p != "" && !strings.HasPrefix(p, "api/") && !strings.HasPrefix(p, "assets/") {
			if _, err := fs.Stat(static, p); err != nil {
				r2 := r.Clone(r.Context())
				r2.URL.Path = "/"
				files.ServeHTTP(w, r2)
				return
			}
		}
		files.ServeHTTP(w, r)
	})
}

// noFraming keeps other sites from framing the app (clickjacking on the Agents shells); its own
// frames (email, agent previews) are same-origin and still work.
func noFraming(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		next.ServeHTTP(w, r)
	})
}

func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// localOnly rejects requests that don't come from this machine (or, with tailnet, a tailnet device)
// and those whose Host/Origin isn't localhost or this machine's tailnet name (blocks DNS-rebinding
// and other websites in your browser from talking to this server).
func localOnly(next http.Handler, tailnet bool) http.Handler {
	isLocal := func(host string) bool { return allowedHost(host, tailnet) }
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !allowedPeer(r.RemoteAddr, tailnet) {
			http.Error(w, "forbidden client", http.StatusForbidden)
			return
		}
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if !isLocal(host) {
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if u, err := url.Parse(origin); err != nil || !isLocal(u.Hostname()) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

// readJSON decodes the JSON request body into v.
func readJSON(r *http.Request, v any) error { return json.NewDecoder(r.Body).Decode(v) }

// reply writes v as JSON, or err (if not nil) as a plain-text error with the given status.
func reply(w http.ResponseWriter, v any, err error, status int) {
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	writeJSON(w, v)
}

// okReply is the answer of requests that return nothing.
var okReply = map[string]bool{"ok": true}

// clientOf returns the client of the account a chat belongs to as a T: the Client itself or one of
// its optional capabilities, with unsupported as the error text when the network doesn't have it.
func clientOf[T any](s *Server, chatID, unsupported string) (T, error) {
	var none T
	acc, err := s.Accts.ForChat(chatID)
	if err != nil {
		return none, err
	}
	c, ok := acc.Client.(T)
	if !ok {
		return none, errors.New(unsupported)
	}
	return c, nil
}

func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	ch, unsubscribe := s.Hub.Subscribe()
	defer unsubscribe()
	fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()
	ping := time.NewTicker(25 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case b := <-ch:
			fmt.Fprintf(w, "data: %s\n\n", b)
			flusher.Flush()
		case <-ping.C:
			fmt.Fprint(w, "event: ping\ndata: {}\n\n") // a named event: the page watches it to notice a dead connection (connection.ts)
			flusher.Flush()
		}
	}
}

// PluginHost is what the plugins' Start and routes get from this server (plugin.Host).
func (s *Server) PluginHost(ctx context.Context, localURL string) *plugin.Host {
	return &plugin.Host{
		Ctx: ctx, Store: s.Store, Hub: s.Hub, Accounts: s.Accts,
		DataDir: s.DataDir, MediaDir: s.MediaDir, LocalURL: localURL, PublicOAuth: s.OAuthPublic,
		IsAuthenticated: s.Auth.isAuthenticated,
		MediaPath:       s.mediaPath,
		Note:            note,
	}
}
