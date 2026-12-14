// Tests for OAuth redirect URL selection based on request host.
package web

import (
	"net/http/httptest"
	"testing"
)

// Sign-in started on the Mac returns to loopback (works without the tunnel); from the phone, to the public host.
func TestOAuthRedirectFor(t *testing.T) {
	pub := "https://m.example.com/api/gm/oauth/callback"
	s := &Server{OAuthPublic: pub}
	for host, want := range map[string]string{
		"127.0.0.1:8787": "", "localhost:8787": "", "[::1]:8787": "",
		"m.example.com": pub, "myhost.tail0000.ts.net:8787": pub,
	} {
		r := httptest.NewRequest("POST", "/api/gm/oauth/start", nil)
		r.Host = host
		if got := s.oauthRedirectFor(r); got != want {
			t.Errorf("%s: got %q want %q", host, got, want)
		}
	}
	if got := (&Server{}).oauthRedirectFor(httptest.NewRequest("POST", "http://m.example.com/", nil)); got != "" {
		t.Errorf("unset: %q", got)
	}
}
