// Tests for session authentication, login isolation, rate limiting, and redirect validation.
package web

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"messenger/network"
	"messenger/store"
)

func testBundlePath(t *testing.T) string {
	t.Helper()
	static, err := fs.Sub(webFS, "dist")
	if err != nil {
		t.Fatal(err)
	}
	entries, err := fs.ReadDir(static, "assets")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".js") {
			return "/assets/" + e.Name()
		}
	}
	t.Fatal("no .js bundle found in embedded dist/assets")
	return ""
}

func newLocalReq(method, target string, body string) *http.Request {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	req.RemoteAddr = "127.0.0.1:54321"
	req.Host = "127.0.0.1:8787"
	if body != "" {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	return req
}

func TestAuthIsolationAndLifecycle(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "app.db"))
	if err != nil {
		t.Fatal(err)
	}
	auth := NewAuth("admin", "s3cr3t!", st)
	auth.failDelay = 0
	srv := &Server{Store: st, Hub: network.NewHub(), Auth: auth, Tailnet: true}
	h := srv.Routes()
	bundle := testBundlePath(t)

	// 1. Unauthenticated GET / redirects to /login and never serves SPA HTML.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, newLocalReq(http.MethodGet, "/", ""))
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/login" {
		t.Fatalf("GET / unauth = %d loc=%q, want 303 /login", rec.Code, rec.Header().Get("Location"))
	}
	if strings.Contains(rec.Body.String(), "<script") || strings.Contains(rec.Body.String(), "/assets/") {
		t.Fatalf("GET / unauth leaked SPA markup: %q", rec.Body.String())
	}

	// 2. Unauthenticated GET JS bundle returns 401 and does not serve JS.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, newLocalReq(http.MethodGet, bundle, ""))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("GET %s unauth = %d, want 401", bundle, rec.Code)
	}
	if rec.Body.Len() > 64 {
		t.Fatalf("GET %s unauth leaked bundle (%d bytes)", bundle, rec.Body.Len())
	}

	// 3. Unauthenticated API routes return 401.
	for _, path := range []string{"/api/status", "/api/chats", "/api/events"} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, newLocalReq(http.MethodGet, path, ""))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("GET %s unauth = %d, want 401", path, rec.Code)
		}
	}

	// 4. GET /login serves standalone login page with no SPA or API references.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, newLocalReq(http.MethodGet, "/login", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /login = %d, want 200", rec.Code)
	}
	loginHTML := rec.Body.String()
	if !strings.Contains(loginHTML, `action="/login"`) || !strings.Contains(loginHTML, `name="username"`) {
		t.Fatalf("GET /login missing login form")
	}
	if strings.Contains(loginHTML, "/api/") || strings.Contains(loginHTML, "/assets/") {
		t.Fatalf("GET /login exposed SPA/API routes")
	}

	// 5. Wrong password returns 401 and sets no cookie.
	form := url.Values{"username": {"admin"}, "password": {"wrong"}}.Encode()
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, newLocalReq(http.MethodPost, "/login", form))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("POST /login wrong password = %d, want 401", rec.Code)
	}
	if len(rec.Result().Cookies()) != 0 {
		t.Fatalf("POST /login wrong password set cookies: %v", rec.Result().Cookies())
	}

	// 6. Correct credentials set HttpOnly SameSite=Lax session cookie and redirect to /.
	form = url.Values{"username": {"admin"}, "password": {"s3cr3t!"}}.Encode()
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, newLocalReq(http.MethodPost, "/login", form))
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/" {
		t.Fatalf("POST /login valid = %d loc=%q, want 303 /", rec.Code, rec.Header().Get("Location"))
	}
	var sess *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookieName {
			sess = c
		}
	}
	if sess == nil || sess.Value == "" || !sess.HttpOnly || sess.SameSite != http.SameSiteLaxMode {
		t.Fatalf("bad session cookie: %+v", sess)
	}

	// 7. Authenticated GET / serves SPA HTML with Cache-Control: no-store.
	req := newLocalReq(http.MethodGet, "/", "")
	req.AddCookie(sess)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "/assets/") {
		t.Fatalf("GET / auth = %d, missing SPA HTML", rec.Code)
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("GET / auth Cache-Control = %q, want no-store", rec.Header().Get("Cache-Control"))
	}

	// 8. Authenticated GET JS bundle serves the bundle.
	req = newLocalReq(http.MethodGet, bundle, "")
	req.AddCookie(sess)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.Len() < 100 {
		t.Fatalf("GET %s auth = %d (%d bytes), want 200 with JS bundle", bundle, rec.Code, rec.Body.Len())
	}

	// 9. Authenticated GET /api/status returns 200 with authEnabled:true.
	req = newLocalReq(http.MethodGet, "/api/status", "")
	req.AddCookie(sess)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"authEnabled":true`) {
		t.Fatalf("GET /api/status auth = %d body=%q", rec.Code, rec.Body.String())
	}

	// 10. Changing APP_PASSWORD invalidates existing session in the same DB.
	authRotated := NewAuth("admin", "new-password!", st)
	hRotated := (&Server{Store: st, Hub: network.NewHub(), Auth: authRotated, Tailnet: true}).Routes()
	req = newLocalReq(http.MethodGet, bundle, "")
	req.AddCookie(sess)
	rec = httptest.NewRecorder()
	hRotated.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("old session after password change = %d, want 401", rec.Code)
	}

	// 11. POST /logout revokes the session and redirects to /login.
	req = newLocalReq(http.MethodPost, "/logout", "")
	req.AddCookie(sess)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/login" {
		t.Fatalf("POST /logout = %d loc=%q, want 303 /login", rec.Code, rec.Header().Get("Location"))
	}

	// Reusing the logged-out cookie is rejected.
	req = newLocalReq(http.MethodGet, bundle, "")
	req.AddCookie(sess)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("GET %s after logout = %d, want 401", bundle, rec.Code)
	}
}

func TestAuthRateLimitAndDisabled(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "app.db"))
	if err != nil {
		t.Fatal(err)
	}

	// Password-only mode (no APP_USER) + rate limit.
	auth := NewAuth("", "onlypass", st)
	auth.failDelay = 0
	h := (&Server{Store: st, Hub: network.NewHub(), Auth: auth, Tailnet: true}).Routes()

	bad := url.Values{"password": {"nope"}}.Encode()
	for i := 0; i < maxLoginFails; i++ {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, newLocalReq(http.MethodPost, "/login", bad))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d = %d, want 401", i+1, rec.Code)
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, newLocalReq(http.MethodPost, "/login", bad))
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("rate-limited attempt = %d, want 429", rec.Code)
	}

	// Disabled auth passes through and redirects /login -> /.
	disabled := NewAuth("", "", st)
	h2 := (&Server{Store: st, Hub: network.NewHub(), Auth: disabled, Tailnet: true}).Routes()
	rec = httptest.NewRecorder()
	h2.ServeHTTP(rec, newLocalReq(http.MethodGet, "/api/status", ""))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"authEnabled":false`) {
		t.Fatalf("disabled auth /api/status = %d body=%q", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h2.ServeHTTP(rec, newLocalReq(http.MethodGet, "/login", ""))
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/" {
		t.Fatalf("disabled auth /login = %d loc=%q, want 303 /", rec.Code, rec.Header().Get("Location"))
	}
}

func TestLoginNextOnlyLocalPaths(t *testing.T) {
	for p, want := range map[string]string{
		"/chat/tg:u1":      "/chat/tg:u1",
		"//evil.com":       "/",
		"/\\evil.com":      "/",
		"/\t/evil.com":     "/", // browsers drop the tab: "//evil.com"
		"/\n/evil.com":     "/",
		"https://evil.com": "/",
		"/login?x":         "/",
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.AddCookie(&http.Cookie{Name: loginNextCookie, Value: url.QueryEscape(p)})
		if got := loginNext(httptest.NewRecorder(), r); got != want {
			t.Errorf("loginNext(%q) = %q, want %q", p, got, want)
		}
	}
}
