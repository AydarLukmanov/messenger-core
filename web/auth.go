// Session authentication: login page, session cookies, rate limiting, and middleware gating the app.
package web

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"html/template"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode"

	"messenger/store"
)

const (
	sessionCookieName = "messenger_session"
	sessionTTL        = 30 * 24 * time.Hour
	maxLoginFails     = 10
	loginFailWindow   = time.Minute
)

// Auth gates the SPA, static JS/CSS bundles, and all /api/* routes behind a separate login page.
// Only GET /login, POST /login, and POST /logout are reachable without a valid session cookie.
type Auth struct {
	user      string // optional; when empty only password is required
	password  string // when empty, auth is disabled
	store     *store.Store
	failDelay time.Duration

	mu    sync.Mutex
	fails map[string][]time.Time
}

func NewAuth(user, pass string, st *store.Store) *Auth {
	return &Auth{
		user:      strings.TrimSpace(user),
		password:  pass,
		store:     st,
		failDelay: 250 * time.Millisecond,
		fails:     map[string][]time.Time{},
	}
}

func (a *Auth) Enabled() bool {
	return a != nil && a.password != "" && a.store != nil
}

func (a *Auth) RequireUser() bool {
	return a != nil && a.user != ""
}

// Require wraps a protected handler (the SPA, JS/CSS bundles, and all /api/* routes).
// Unauthenticated requests never reach next: HTML navigations redirect to /login,
// and API/asset requests get 401 Unauthorized.
func (a *Auth) Require(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.Enabled() || a.isAuthenticated(r) {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if isBrowserNavigation(r) {
			// remember the page (e.g. /chat/tg:u1, /agents/…) so signing in returns to it
			if r.URL.Path != "/" {
				http.SetCookie(w, &http.Cookie{Name: loginNextCookie, Value: url.QueryEscape(r.URL.RequestURI()), Path: "/", MaxAge: 600, HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: isHTTPS(r)})
			}
			http.Redirect(w, r, "/login", http.StatusSeeOther)
			return
		}
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	})
}

func isBrowserNavigation(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	p := r.URL.Path
	if strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/assets/") {
		return false
	}
	return p == "/" || p == "/index.html" || strings.Contains(r.Header.Get("Accept"), "text/html")
}

func (a *Auth) loginPage(w http.ResponseWriter, r *http.Request) {
	if !a.Enabled() || a.isAuthenticated(r) {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	a.renderLogin(w, http.StatusOK, "", "")
}

func (a *Auth) loginSubmit(w http.ResponseWriter, r *http.Request) {
	if !a.Enabled() {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	client := clientKey(r)
	if a.rateLimited(client) {
		a.renderLogin(w, http.StatusTooManyRequests, "Too many failed attempts. Try again in a minute.", "")
		return
	}
	if err := r.ParseForm(); err != nil {
		a.renderLogin(w, http.StatusBadRequest, "Invalid request.", "")
		return
	}
	user := strings.TrimSpace(r.FormValue("username"))
	pass := r.FormValue("password")

	ok := constantEqual(pass, a.password)
	if a.user != "" {
		ok = constantEqual(user, a.user) && ok
	}
	if !ok {
		a.recordFailure(client)
		if a.failDelay > 0 {
			time.Sleep(a.failDelay)
		}
		msg := "Invalid password."
		if a.user != "" {
			msg = "Invalid username or password."
		}
		a.renderLogin(w, http.StatusUnauthorized, msg, user)
		return
	}

	a.clearFailures(client)
	token, err := randomToken()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	now := time.Now()
	exp := now.Add(sessionTTL)
	if err := a.store.CreateSession(a.sessionHash(token), exp.Unix()); err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	_ = a.store.PruneSessions(now.Unix())

	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   int(sessionTTL.Seconds()),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   isHTTPS(r),
	})
	http.Redirect(w, r, loginNext(w, r), http.StatusSeeOther)
}

const loginNextCookie = "login_next"

// loginNext returns the page saved by Require (only a local path), and clears it.
func loginNext(w http.ResponseWriter, r *http.Request) string {
	c, err := r.Cookie(loginNextCookie)
	if err != nil {
		return "/"
	}
	http.SetCookie(w, &http.Cookie{Name: loginNextCookie, Path: "/", MaxAge: -1})
	p, err := url.QueryUnescape(c.Value)
	if err != nil || !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") || strings.Contains(p, "\\") || strings.ContainsFunc(p, unicode.IsControl) || strings.HasPrefix(p, "/login") {
		return "/"
	}
	return p
}

func (a *Auth) logout(w http.ResponseWriter, r *http.Request) {
	if !a.Enabled() {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	if c, err := r.Cookie(sessionCookieName); err == nil && c.Value != "" {
		_ = a.store.DeleteSession(a.sessionHash(c.Value))
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   isHTTPS(r),
	})
	http.Redirect(w, r, "/login", http.StatusSeeOther)
}

func (a *Auth) isAuthenticated(r *http.Request) bool {
	if !a.Enabled() {
		return true
	}
	c, err := r.Cookie(sessionCookieName)
	if err != nil || c.Value == "" {
		return false
	}
	return a.store.HasSession(a.sessionHash(c.Value), time.Now().Unix())
}

// sessionHash binds each stored session hash to the active credentials so changing
// APP_USER or APP_PASSWORD in .env immediately invalidates older sessions.
func (a *Auth) sessionHash(token string) string {
	h := sha256.New()
	h.Write([]byte(token))
	h.Write([]byte{0})
	h.Write([]byte(a.user))
	h.Write([]byte{0})
	h.Write([]byte(a.password))
	return hex.EncodeToString(h.Sum(nil))
}

func constantEqual(a, b string) bool {
	ha := sha256.Sum256([]byte(a))
	hb := sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(ha[:], hb[:]) == 1
}

func randomToken() (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b[:]), nil
}

func isHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func clientKey(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		// Cloudflare Tunnel sets CF-Connecting-IP to the real client; X-Forwarded-For's first entry
		// would be whatever the client sent.
		if cf := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cf != "" {
			return cf
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			if first, _, _ := strings.Cut(xff, ","); strings.TrimSpace(first) != "" {
				return strings.TrimSpace(first)
			}
		}
	}
	return host
}

func (a *Auth) rateLimited(client string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	cutoff := time.Now().Add(-loginFailWindow)
	recent := a.pruneFailsLocked(client, cutoff)
	return len(recent) >= maxLoginFails
}

func (a *Auth) recordFailure(client string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	recent := a.pruneFailsLocked(client, now.Add(-loginFailWindow))
	a.fails[client] = append(recent, now)
}

func (a *Auth) clearFailures(client string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.fails, client)
}

func (a *Auth) pruneFailsLocked(client string, cutoff time.Time) []time.Time {
	list := a.fails[client]
	kept := list[:0]
	for _, t := range list {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	if len(kept) == 0 {
		delete(a.fails, client)
		return nil
	}
	a.fails[client] = kept
	return kept
}

func (a *Auth) renderLogin(w http.ResponseWriter, status int, errMsg, username string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Frame-Options", "DENY")
	w.WriteHeader(status)
	_ = loginTmpl.Execute(w, struct {
		NeedUser bool
		Username string
		Error    string
	}{
		NeedUser: a.user != "",
		Username: username,
		Error:    errMsg,
	})
}

var loginTmpl = template.Must(template.New("login").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#151a21">
<title>Sign in · Messenger</title>
<script>try{var t=localStorage.getItem('theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>
<style>
:root{color-scheme:dark;--bg:#0e1116;--panel:#151a21;--line:#232a35;--text:#e6e9ef;--muted:#8a93a6;--accent:#4c8dff;--bad:#ff7b72;--input:#0f1319}
:root[data-theme=light]{color-scheme:light;--bg:#fff;--panel:#f5f6f8;--line:#dde1e7;--text:#1b1f24;--muted:#667085;--accent:#2f6fec;--bad:#cf222e;--input:#fff}
@media (prefers-color-scheme:light){:root:not([data-theme=dark]){color-scheme:light;--bg:#fff;--panel:#f5f6f8;--line:#dde1e7;--text:#1b1f24;--muted:#667085;--accent:#2f6fec;--bad:#cf222e;--input:#fff}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:var(--bg);color:var(--text);display:grid;place-items:center;padding:20px}
main{width:100%;max-width:340px;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:24px 22px}
h1{margin:0 0 4px;font-size:18px;font-weight:600}
p.sub{margin:0 0 18px;color:var(--muted);font-size:13px}
form{display:flex;flex-direction:column;gap:12px}
label{display:flex;flex-direction:column;gap:5px;font-size:13px;color:var(--muted)}
input{font:inherit;font-size:16px;color:var(--text);background:var(--input);border:1px solid var(--line);border-radius:8px;padding:10px 12px;outline:none;width:100%}
input:focus{border-color:var(--accent)}
button{margin-top:4px;font:inherit;font-weight:600;color:#fff;background:var(--accent);border:1px solid var(--accent);border-radius:8px;padding:10px 14px;cursor:pointer}
button:hover{filter:brightness(1.08)}
.err{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bad) 12%,transparent);border:1px solid color-mix(in srgb,var(--bad) 35%,transparent);color:var(--bad);font-size:13px}
</style>
</head>
<body>
<main>
<h1>Messenger</h1>
<p class="sub">Sign in to continue</p>
<form method="POST" action="/login">
{{- if .Error}}
<p class="err">{{.Error}}</p>
{{- end}}
{{- if .NeedUser}}
<label>Username<input name="username" type="text" value="{{.Username}}" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
{{- else}}
<label>Password<input name="password" type="password" autocomplete="current-password" required autofocus></label>
{{- end}}
<button type="submit">Sign in</button>
</form>
</main>
</body>
</html>
`))
