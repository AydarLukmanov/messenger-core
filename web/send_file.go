// File upload handler: sends an attached file with optional caption and caches a local copy.
package web

import (
	"context"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"messenger/network"
	"messenger/store"
)

const maxFileBytes = 50 << 20

// sendFile handles a multipart upload with field "file" and optional caption ("text").
// Called from sendImage after ParseMultipartForm.
func (s *Server) sendFile(w http.ResponseWriter, r *http.Request, id string) {
	f, hdr, err := r.FormFile("file")
	if err != nil {
		http.Error(w, "no file", http.StatusBadRequest)
		return
	}
	data, err := io.ReadAll(io.LimitReader(f, maxFileBytes+1))
	f.Close()
	if err != nil || len(data) == 0 || len(data) > maxFileBytes {
		http.Error(w, "file too large or empty", http.StatusBadRequest)
		return
	}
	name := network.CleanFileName(hdr.Filename)
	mimeType := network.DetectFileMIME(name, hdr.Header.Get("Content-Type"), data)
	caption := strings.TrimSpace(r.FormValue("text"))
	topic, _ := strconv.Atoi(r.FormValue("topic"))
	replyTo := strings.TrimSpace(r.FormValue("replyTo"))
	uploadID := strings.TrimSpace(r.FormValue("uploadId"))

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	ctx, doneUpload := s.withUploadProgress(ctx, id, uploadID, int64(len(data)))
	var m store.Message
	c, err := clientOf[network.FileSender](s, id, "sending files is not supported for this network yet")
	if err == nil {
		m, err = c.SendFile(ctx, id, data, name, mimeType, caption, topic, replyTo)
	}
	if err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	// cache our own copy so opening the file works without downloading it back
	if err := os.MkdirAll(s.MediaDir, 0o700); err == nil {
		_ = os.WriteFile(s.mediaPath(m.ChatID, m.ID), data, 0o600)
	}
	doneUpload(m.ID)
	note(r, "msgId", m.ID)
	writeJSON(w, m)
}
