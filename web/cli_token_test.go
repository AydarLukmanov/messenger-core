// Tests for CLI bearer token loopback and proxy-header checks.
package web

import (
	"net/http/httptest"
	"testing"
)

func TestCLIAllowed(t *testing.T) {
	s := &Server{CLIToken: "secret-token-0123456789abcdef0123456789"}
	req := func(remote, auth string, hdr map[string]string) bool {
		r := httptest.NewRequest("GET", "/api/cli/media?chat=a&id=b", nil)
		r.RemoteAddr = remote
		if auth != "" {
			r.Header.Set("Authorization", auth)
		}
		for k, v := range hdr {
			r.Header.Set(k, v)
		}
		return s.cliAllowed(r)
	}
	ok := "Bearer " + s.CLIToken
	if !req("127.0.0.1:5000", ok, nil) || !req("[::1]:5000", ok, nil) {
		t.Error("loopback with the token should pass")
	}
	if req("127.0.0.1:5000", "", nil) || req("127.0.0.1:5000", "Bearer wrong", nil) {
		t.Error("missing/wrong token must fail")
	}
	if req("100.64.0.5:5000", ok, nil) {
		t.Error("non-loopback peer must fail")
	}
	if req("127.0.0.1:5000", ok, map[string]string{"Cf-Connecting-Ip": "1.2.3.4"}) || req("127.0.0.1:5000", ok, map[string]string{"X-Forwarded-For": "1.2.3.4"}) {
		t.Error("proxied/tunneled requests must fail")
	}
	if (&Server{}).cliAllowed(httptest.NewRequest("GET", "/", nil)) {
		t.Error("no token configured must fail")
	}
}
