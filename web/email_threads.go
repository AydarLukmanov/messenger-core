// Email thread routes for email networks (network.Emailer): per-email headers, reply/reply-all/forward with attachments, labels, and stars.
package web

import (
	"context"
	"io"
	"net/http"
	"strings"
	"time"

	"messenger/network"
)

func (s *Server) emailRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/chats/{id}/emails", s.emailThread)
	mux.HandleFunc("GET /api/chats/{id}/emaillabels", s.emailLabels)
	mux.HandleFunc("POST /api/chats/{id}/email", s.sendEmail)
	mux.HandleFunc("POST /api/chats/{id}/messages/{mid}/star", s.starEmail)
}

const errNotEmail = "not an email thread"

func (s *Server) emailThread(w http.ResponseWriter, r *http.Request) {
	g, err := clientOf[network.Emailer](s, r.PathValue("id"), errNotEmail)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	t, err := g.EmailThread(r.PathValue("id"))
	reply(w, t, err, http.StatusInternalServerError)
}

func (s *Server) emailLabels(w http.ResponseWriter, r *http.Request) {
	g, err := clientOf[network.Emailer](s, r.PathValue("id"), errNotEmail)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	l, err := g.ThreadLabels(r.PathValue("id"))
	reply(w, l, err, statusUpstream)
}

func (s *Server) starEmail(w http.ResponseWriter, r *http.Request) {
	var body struct{ On bool }
	if err := readJSON(r, &body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	g, err := clientOf[network.Emailer](s, r.PathValue("id"), errNotEmail)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	err = g.SetStar(r.PathValue("id"), r.PathValue("mid"), body.On)
	reply(w, map[string]bool{"starred": body.On}, err, statusUpstream)
}

// sendEmail takes a multipart form: mode (reply | all | forward), replyTo, to, cc, subject, text,
// keepFiles=1 (forward the original's attachments) and any number of "file" fields.
func (s *Server) sendEmail(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	r.Body = http.MaxBytesReader(w, r.Body, network.MaxEmailAttach+2<<20)
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		http.Error(w, "attachments too large (at most 25 MB per email) or a malformed upload", http.StatusBadRequest)
		return
	}
	o := network.EmailOut{Mode: r.FormValue("mode"), ReplyTo: strings.TrimSpace(r.FormValue("replyTo")), To: r.FormValue("to"),
		Cc: r.FormValue("cc"), Subject: r.FormValue("subject"), Text: r.FormValue("text"), KeepFiles: r.FormValue("keepFiles") == "1"}
	switch o.Mode {
	case "reply", "all", "forward":
	default:
		http.Error(w, "mode must be reply, all or forward", http.StatusBadRequest)
		return
	}
	if r.MultipartForm != nil {
		for _, fh := range r.MultipartForm.File["file"] {
			f, err := fh.Open()
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			data, err := io.ReadAll(io.LimitReader(f, network.MaxEmailAttach+1))
			f.Close()
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			name := network.CleanFileName(fh.Filename)
			o.Files = append(o.Files, network.EmailFile{Name: name, Mime: network.DetectFileMIME(name, fh.Header.Get("Content-Type"), data), Data: data})
		}
	}
	g, err := clientOf[network.Emailer](s, id, errNotEmail)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()
	m, err := g.SendEmail(ctx, id, o)
	if err == nil {
		note(r, "msgId", m.ID)
	}
	reply(w, m, err, statusUpstream)
}
