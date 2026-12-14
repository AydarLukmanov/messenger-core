// Package plugin lets compiled-in plugins add HTTP routes and background work to the server. A plugin is
// a Go module that calls Register (and/or network.Register, voice.RegisterProvider) from its init();
// a build includes it by importing it (see README.md, "Writing a plugin").
package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"

	"messenger/accounts"
	"messenger/network"
	"messenger/store"
)

// StatusUpstream answers errors from a remote service. Not 502: Cloudflare (a public tunnel) replaces an
// origin's 502 with its own page, hiding the message.
const StatusUpstream = 424

// Host is what the server lends plugins.
type Host struct {
	Ctx      context.Context // ends when the server stops
	Store    *store.Store
	Hub      *network.Hub
	Accounts *accounts.Accounts
	DataDir  string // ~/.messenger/data
	MediaDir string // downloaded media cache
	LocalURL string // this server on loopback, "http://127.0.0.1:8787"
	// PublicOAuth is the OAuth callback for browsers on other devices (GOOGLE_OAUTH_REDIRECT), "" = none.
	PublicOAuth string
	// IsAuthenticated tells whether a request carries a valid app session (for public routes).
	IsAuthenticated func(r *http.Request) bool
	// MediaPath is the cache file of a key pair (chat and message IDs) in MediaDir.
	MediaPath func(a, b string) string
	// Note adds a key/value to the request's line in the interaction log.
	Note func(r *http.Request, key string, v any)
}

// OAuthRedirectFor is where an OAuth provider should send a browser back: "" (the plugin's loopback
// default) when the sign-in was started on this computer, else the public callback.
func (h *Host) OAuthRedirectFor(r *http.Request) string {
	host := r.Host
	if hh, _, err := net.SplitHostPort(host); err == nil {
		host = hh
	}
	switch strings.ToLower(strings.Trim(host, "[]")) {
	case "localhost", "127.0.0.1", "::1":
		return ""
	}
	return h.PublicOAuth
}

// Module is a plugin's server part. All fields are optional.
type Module struct {
	ID string
	// Start runs once at start-up, after the accounts are loaded (background sync etc.).
	Start func(h *Host)
	// Routes adds routes behind the app login; Public adds routes without it (OAuth callbacks).
	Routes func(mux *http.ServeMux, h *Host)
	Public func(mux *http.ServeMux, h *Host)
}

var (
	mu      sync.Mutex
	modules = map[string]Module{}
)

// Register adds a module; call it from init().
func Register(m Module) {
	mu.Lock()
	defer mu.Unlock()
	if m.ID == "" {
		panic("plugin.Register: ID is required")
	}
	if _, dup := modules[m.ID]; dup {
		panic("plugin.Register: " + m.ID + " registered twice")
	}
	modules[m.ID] = m
}

// Modules lists the registered modules by ID.
func Modules() []Module {
	mu.Lock()
	defer mu.Unlock()
	list := make([]Module, 0, len(modules))
	for _, m := range modules {
		list = append(list, m)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	return list
}

// WriteJSON writes v as JSON.
func WriteJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

// ReadJSON decodes the JSON request body into v.
func ReadJSON(r *http.Request, v any) error { return json.NewDecoder(r.Body).Decode(v) }

// Reply writes v as JSON, or err (if not nil) as a plain-text error with the given status.
func Reply(w http.ResponseWriter, v any, err error, status int) {
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	WriteJSON(w, v)
}

// OK is the answer of requests that return nothing.
var OK = map[string]bool{"ok": true}

// NoStore marks the answers of next as not cacheable.
func NoStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// IsHTTPS tells whether the browser reached the app over HTTPS (directly or through a proxy).
func IsHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

// ClientOf returns the client of the account a chat belongs to as a T (the Client or a capability),
// with unsupported as the error when the network doesn't have it.
func ClientOf[T any](h *Host, chatID, unsupported string) (T, error) {
	var none T
	acc, err := h.Accounts.ForChat(chatID)
	if err != nil {
		return none, err
	}
	c, ok := acc.Client.(T)
	if !ok {
		return none, errors.New(unsupported)
	}
	return c, nil
}

// Clients returns the clients of all accounts that are a T.
func Clients[T any](h *Host) []T {
	var out []T
	for _, acc := range h.Accounts.List() {
		if c, ok := acc.Client.(T); ok {
			out = append(out, c)
		}
	}
	return out
}
