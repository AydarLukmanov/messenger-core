// Tests for link preview SSRF guards, metadata parsing, and contact text formatting.
package web

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"

	"messenger/network"
)

func TestPublicIP(t *testing.T) {
	for addr, want := range map[string]bool{
		"8.8.8.8": true, "1.1.1.1": true, "2606:4700::1111": true,
		"127.0.0.1": false, "10.1.2.3": false, "192.168.1.1": false, "172.16.0.1": false, "169.254.169.254": false,
		"100.100.1.1": false, "0.0.0.0": false, "::1": false, "::": false, "fe80::1": false, "fc00::1": false,
		"::ffff:127.0.0.1": false, "::ffff:10.0.0.1": false, "224.0.0.1": false, "255.255.255.255": false,
		"64:ff9b::a00:1": false, "fd7a:115c:a1e0::1": false,
		"::7f00:1": false, "2002:7f00:1::1": false, "2001:0:4136:e378::1": false, "2a00:1450:4001::200e": true,
	} {
		if got := publicIP(netip.MustParseAddr(addr)); got != want {
			t.Errorf("publicIP(%s) = %v, want %v", addr, got, want)
		}
	}
}

func TestCheckPreviewURL(t *testing.T) {
	for raw, ok := range map[string]bool{
		"https://example.com/a": true, "http://example.com:8080/": true,
		"ftp://example.com/": false, "file:///etc/passwd": false, "http://localhost/": false, "http://foo.localhost/": false,
		"http://127.0.0.1/": false, "http://[::1]/": false, "http://10.0.0.1/": false, "http://example.com:22/": false,
		"http://user:pw@example.com/": false, "http://intranet/": false, "http://x.ts.net/": false, "http://169.254.169.254/latest": false,
	} {
		u, _ := url.Parse(raw)
		if err := checkPreviewURL(u); (err == nil) != ok {
			t.Errorf("checkPreviewURL(%s) err = %v, want ok=%v", raw, err, ok)
		}
	}
}

// A page on 127.0.0.1 (like the app itself) must not be fetched, even though the URL check is bypassed via DNS.
func TestLinkPreviewBlocksLoopback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<title>secret</title>"))
	}))
	defer srv.Close()
	resp, err := lpClient.Get(srv.URL) // the dialer's own check, without checkPreviewURL
	if err == nil {
		resp.Body.Close()
		t.Fatal("fetched a loopback address")
	}
	if !strings.Contains(err.Error(), "blocked address") {
		t.Fatalf("err = %v, want blocked address", err)
	}
}

func TestFetchLinkPreview(t *testing.T) {
	lpAllowPrivate = true
	defer func() { lpAllowPrivate = false }()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/r" {
			http.Redirect(w, r, "/page", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=windows-1252")
		w.Write([]byte("<html><head><title>Plain</title><meta property=\"og:title\" content=\"Caf\xe9 &amp; more\">" +
			"<meta name=\"description\" content=\"  Some\n text  \"><meta property=\"og:image\" content=\"/img.png\"></head>" +
			"<body><meta property=\"og:title\" content=\"ignored\"></body></html>"))
	}))
	defer srv.Close()
	p, err := fetchLinkPreview(context.Background(), srv.URL+"/r")
	if err != nil {
		t.Fatal(err)
	}
	if p.Title != "Café & more" || p.Description != "Some text" || !p.HasImage || p.image != srv.URL+"/img.png" || p.URL != srv.URL+"/page" {
		t.Fatalf("preview = %+v (image %q)", p, p.image)
	}
}

func TestParseLinkPreviewFallbacks(t *testing.T) {
	base, _ := url.Parse("https://www.example.org/x")
	p := parseLinkPreview(strings.NewReader("<head><title> Hello\n  World </title></head>"), base)
	if p.Title != "Hello World" || p.SiteName != "example.org" || p.HasImage {
		t.Fatalf("preview = %+v", p)
	}
	p = parseLinkPreview(strings.NewReader("<meta property=og:image content='javascript:alert(1)'><title>x</title>"), base)
	if p.HasImage {
		t.Fatalf("javascript: image accepted: %+v", p)
	}
}

func TestContactTexts(t *testing.T) {
	if got := network.ContactText("Ann Lee", "84901234567"); got != "👤 Ann Lee · +84901234567" {
		t.Errorf("contact = %q", got)
	}
	if got := network.VCardPhone("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ann\r\nitem1.TEL;waid=84901234567:+84 90 123 45 67\r\nEND:VCARD"); got != "+84 90 123 45 67" {
		t.Errorf("vcard phone = %q", got)
	}
}
