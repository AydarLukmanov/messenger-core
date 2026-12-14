package web

import (
	"strings"
	"testing"
)

func TestSanitizeEmail(t *testing.T) {
	cid := func(c string) string { return "/cid/" + c }
	in := `<html><head><title>x</title><meta http-equiv="refresh" content="0;url=https://evil"><link rel=stylesheet href="https://evil/a.css">
<style>body{color:red} .h{background:url(https://track/x.png)} .s{background:url('/api/linkpreview?url=https://evil')}</style><script>alert(1)</script></head>
<body onload="alert(2)"><p style="color:blue;background:url(/api/linkpreview?url=https://evil2)" onclick="x()">Hi <b>there</b></p>
<img src="cid:logo@x"><img src="https://track/pixel.gif" width=1><img src="javascript:alert(3)">
<a href="javascript:alert(4)">bad</a><a href="https://ok.example/p?q=1">good</a>
<form action="https://evil"><input name=p><button>go</button></form><iframe src="https://evil"></iframe>
<svg><script>alert(5)</script></svg><custom-tag>kept text</custom-tag><!-- comment --></body></html>`
	out, blocked := sanitizeEmail(in, cid, false)
	for _, bad := range []string{"<script", "alert", "onload", "onclick", "javascript:", "<form", "<input", "<button", "<iframe", "<svg", "<link", "refresh", "pixel.gif", "track/x.png", "/api/linkpreview", "comment", "custom-tag"} {
		if strings.Contains(strings.ToLower(out), bad) {
			t.Errorf("output still contains %q:\n%s", bad, out)
		}
	}
	for _, good := range []string{`src="/cid/logo@x"`, "<b>there</b>", `style="color:blue;background:none"`, `href="https://ok.example/p?q=1"`, `target="_blank"`, "kept text", "body{color:red}", `name="blocked-images" content="2"`} {
		if !strings.Contains(out, good) {
			t.Errorf("output lacks %q:\n%s", good, out)
		}
	}
	if blocked != 2 {
		t.Errorf("blocked = %d, want 2", blocked)
	}
	out, blocked = sanitizeEmail(in, cid, true)
	if blocked != 0 || !strings.Contains(out, "https://track/pixel.gif") || !strings.Contains(out, "https://track/x.png") {
		t.Errorf("remote images allowed: blocked=%d\n%s", blocked, out)
	}
	if strings.Contains(out, "/api/linkpreview") {
		t.Errorf("same-origin CSS url() should still be stripped when remote=true:\n%s", out)
	}
	p := plainEmail("a < b\r\nsee https://x.example/y.")
	if !strings.Contains(p, "a &lt; b\n") || !strings.Contains(p, `<a href="https://x.example/y" target="_blank"`) {
		t.Errorf("PlainEmail = %s", p)
	}
}
