package web

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"messenger/accounts"
	"messenger/network"
	"messenger/store"
)

// An agent queues a picture with a caption (msg send --file): it is stored, listed with its type and size,
// served sandboxed for the preview, and nothing is sent.
func TestCLIOutgoingWithFile(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "app.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertChat(store.Chat{ID: "tg:u1", Network: "telegram", Name: "Will"}, ""); err != nil {
		t.Fatal(err)
	}
	s := &Server{Store: st, Hub: network.NewHub(), CLIToken: "secret-token-0123456789abcdef0123456789"}
	png := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 64)...)
	queue := func(body map[string]any) *httptest.ResponseRecorder {
		js, _ := json.Marshal(body)
		req := httptest.NewRequest("POST", "/api/cli/outgoing", bytes.NewReader(js))
		req.Header.Set("Authorization", "Bearer "+s.CLIToken)
		req.RemoteAddr = "127.0.0.1:5000"
		rec := httptest.NewRecorder()
		s.cliOutgoing(rec, req)
		return rec
	}

	rec := queue(map[string]any{"chat": "tg:u1", "text": "", "file": png, "fileName": "yak.png"})
	if rec.Code != http.StatusOK {
		t.Fatalf("queue with file: %d %s", rec.Code, rec.Body)
	}
	var o outgoingItem
	_ = json.Unmarshal(rec.Body.Bytes(), &o)
	if o.FileMime != "image/png" || o.FileSize != int64(len(png)) || o.FileName != "yak.png" || o.Status != "pending" {
		t.Fatalf("queued item: %+v", o)
	}
	got, err := scanOutgoing(st.DB().QueryRow(`SELECT `+outgoingCols+` FROM outgoing WHERE id = ?`, o.ID))
	if err != nil || got.FileSize != int64(len(png)) {
		t.Fatalf("stored: %+v %v", got, err)
	}

	// a file named like a picture that isn't one is not trusted as a photo
	rec = queue(map[string]any{"chat": "tg:u1", "text": "x", "file": []byte("<script>alert(1)</script>"), "fileName": "evil.png"})
	var bad outgoingItem
	_ = json.Unmarshal(rec.Body.Bytes(), &bad)
	if isPhoto(bad.FileMime) {
		t.Fatalf("fake picture kept mime %q", bad.FileMime)
	}

	// no text and no file is still refused
	if rec := queue(map[string]any{"chat": "tg:u1", "text": " "}); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty: %d", rec.Code)
	}

	// preview: sandboxed, the picture inline
	req := httptest.NewRequest("GET", "/api/outgoing/1/file", nil)
	req.SetPathValue("oid", "1")
	rec = httptest.NewRecorder()
	s.outgoingFile(rec, req)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "image/png" || rec.Header().Get("Content-Security-Policy") == "" || !bytes.Equal(rec.Body.Bytes(), png) {
		t.Fatalf("preview: %d %v", rec.Code, rec.Header())
	}
	req = httptest.NewRequest("GET", "/api/outgoing/2/file", nil)
	req.SetPathValue("oid", "2")
	rec = httptest.NewRecorder()
	s.outgoingFile(rec, req)
	if rec.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("non-picture served as %q", rec.Header().Get("Content-Type"))
	}
}

// A new email (msg send --email) is checked before it is queued: one valid address, a one-line subject,
// text only, and one of my Gmail accounts. Nothing is sent.
func TestCLIOutgoingEmailValidation(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "app.db"))
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{Store: st, Hub: network.NewHub(), CLIToken: "secret-token-0123456789abcdef0123456789",
		Accts: accounts.New(t.Context(), t.TempDir(), st, network.NewHub())}
	queue := func(body map[string]any) int {
		js, _ := json.Marshal(body)
		req := httptest.NewRequest("POST", "/api/cli/outgoing", bytes.NewReader(js))
		req.Header.Set("Authorization", "Bearer "+s.CLIToken)
		req.RemoteAddr = "127.0.0.1:5000"
		rec := httptest.NewRecorder()
		s.cliOutgoing(rec, req)
		return rec.Code
	}
	ok := map[string]any{"email": "a@example.com", "subject": "Hi", "account": "gm9", "text": "hello"}
	with := func(k string, v any) map[string]any {
		m := map[string]any{}
		for a, b := range ok {
			m[a] = b
		}
		m[k] = v
		return m
	}
	for name, c := range map[string]struct {
		body map[string]any
		code int
	}{
		"bad address":       {with("email", "not an address"), http.StatusBadRequest},
		"no subject":        {with("subject", " "), http.StatusBadRequest},
		"subject injection": {with("subject", "Hi\r\nBcc: x@y.z"), http.StatusBadRequest},
		"with a file":       {with("file", []byte("x")), http.StatusBadRequest},
		"with a chat":       {with("chat", "tg:u1"), http.StatusBadRequest},
		"unknown account":   {ok, http.StatusNotFound},
	} {
		if got := queue(c.body); got != c.code {
			t.Errorf("%s: %d, want %d", name, got, c.code)
		}
	}
	var n int
	_ = st.DB().QueryRow(`SELECT count(*) FROM outgoing`).Scan(&n)
	if n != 0 {
		t.Fatalf("%d rows queued", n)
	}
}
