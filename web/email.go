// Email body and embedded cid: image HTTP handlers, sanitized and cached in MediaDir.
package web

import (
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"

	"messenger/network"
)

// emailHTML serves an email as a sanitized standalone page for a sandboxed iframe.
// ?images=1 also lets remote images load.
func (s *Server) emailHTML(w http.ResponseWriter, r *http.Request) {
	chatID, msgID := r.PathValue("id"), r.PathValue("mid")
	m, err := s.Store.Message(chatID, msgID)
	if err != nil {
		http.Error(w, "no such message", http.StatusNotFound)
		return
	}
	path := s.mediaPath(chatID, msgID+"\x00email")
	raw, err := os.ReadFile(path)
	if err != nil {
		gm, err := clientOf[network.Emailer](s, chatID, "not an email chat")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		body, isHTML, err := gm.EmailBody(m)
		if err != nil {
			log.Printf("email %s/%s: %v", chatID, msgID, err)
			http.Error(w, "could not load the email: "+err.Error(), statusUpstream)
			return
		}
		kind := "t"
		if isHTML {
			kind = "h"
		}
		raw = []byte(kind + body)
		if err := os.MkdirAll(s.MediaDir, 0o700); err == nil {
			_ = os.WriteFile(path, raw, 0o600)
		}
	}
	remote := r.URL.Query().Get("images") == "1"
	var page string
	if len(raw) > 0 && raw[0] == 'h' {
		base := "/api/chats/" + url.PathEscape(chatID) + "/messages/" + url.PathEscape(msgID) + "/cid/"
		page, _ = sanitizeEmail(string(raw[1:]), func(cid string) string { return base + url.PathEscape(cid) }, remote)
	} else {
		page = plainEmail(strings.TrimPrefix(string(raw), "t"))
	}
	img := "'self' data:"
	font := "data:"
	if remote {
		img += " https: http:"
		font += " https:"
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "private, no-cache")
	// No scripts at all; only inline styles and images; the frame may open links in new tabs.
	// allow-same-origin (without allow-scripts) only lets the app measure the page's height.
	h.Set("Content-Security-Policy", "default-src 'none'; img-src "+img+"; font-src "+font+
		"; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"+
		"; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox")
	_, _ = w.Write([]byte(page))
}

// emailCID serves an image embedded in an email (referenced as cid: in its HTML).
func (s *Server) emailCID(w http.ResponseWriter, r *http.Request) {
	chatID, msgID, cid := r.PathValue("id"), r.PathValue("mid"), r.PathValue("cid")
	m, err := s.Store.Message(chatID, msgID)
	if err != nil {
		http.Error(w, "no such message", http.StatusNotFound)
		return
	}
	path := s.mediaPath(chatID, msgID+"\x00cid\x00"+cid)
	typ := ""
	if b, err := os.ReadFile(path + ".type"); err == nil {
		typ = string(b)
	}
	if _, err := os.Stat(path); err != nil {
		gm, err := clientOf[network.Emailer](s, chatID, "not an email chat")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		err = s.download(path, func(out io.Writer) error {
			t, err := gm.EmailCID(m, cid, out)
			typ = t
			return err
		})
		if err != nil {
			http.Error(w, err.Error(), statusUpstream)
			return
		}
		_ = os.WriteFile(path+".type", []byte(typ), 0o600)
	}
	if !strings.HasPrefix(typ, "image/") || strings.Contains(typ, "svg") {
		typ = "application/octet-stream"
	}
	h := w.Header()
	h.Set("Content-Type", typ)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "private, max-age=604800")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	http.ServeFile(w, r, path)
}
