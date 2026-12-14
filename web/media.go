// Media handlers: sending pictures, serving cached message media, and the sticker picker.
package web

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"messenger/network"
	"messenger/store"
)

const maxImageBytes = 20 << 20

// sendImage sends a pasted image (multipart field "image") or attached file (field "file") with an optional caption ("text").
func (s *Server) sendImage(w http.ResponseWriter, r *http.Request, id string) {
	r.Body = http.MaxBytesReader(w, r.Body, maxFileBytes+1<<20)
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		http.Error(w, "upload too large or malformed", http.StatusBadRequest)
		return
	}
	if r.MultipartForm != nil && len(r.MultipartForm.File["file"]) > 0 {
		s.sendFile(w, r, id)
		return
	}
	if r.MultipartForm != nil && len(r.MultipartForm.File["voice"]) > 0 {
		s.sendVoice(w, r, id) // send_voice.go
		return
	}
	f, _, err := r.FormFile("image")
	if err != nil {
		http.Error(w, "no image", http.StatusBadRequest)
		return
	}
	data, err := io.ReadAll(io.LimitReader(f, maxImageBytes+1))
	f.Close()
	if err != nil || len(data) == 0 || len(data) > maxImageBytes {
		http.Error(w, "image too large or empty", http.StatusBadRequest)
		return
	}
	mimeType := http.DetectContentType(data)
	if !strings.HasPrefix(mimeType, "image/") {
		http.Error(w, "not an image", http.StatusBadRequest)
		return
	}
	caption := strings.TrimSpace(r.FormValue("text"))
	topic, _ := strconv.Atoi(r.FormValue("topic"))
	replyTo := strings.TrimSpace(r.FormValue("replyTo"))
	uploadID := strings.TrimSpace(r.FormValue("uploadId"))
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	ctx, doneUpload := s.withUploadProgress(ctx, id, uploadID, int64(len(data)))
	var m store.Message
	c, err := clientOf[network.ImageSender](s, id, "sending images is not supported for this network yet")
	if err == nil {
		m, err = c.SendImage(ctx, id, data, mimeType, caption, topic, replyTo)
	}
	if err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	// cache our own copy so the image shows without downloading it back
	if err := os.MkdirAll(s.MediaDir, 0o700); err == nil {
		_ = os.WriteFile(s.mediaPath(m.ChatID, m.ID), data, 0o600)
	}
	doneUpload(m.ID)
	note(r, "msgId", m.ID)
	writeJSON(w, m)
}

// withUploadProgress attaches a throttled SSE upload-progress reporter to ctx when uploadID is set.
// Call the returned done function with the sent message ID once the upload finishes.
func (s *Server) withUploadProgress(ctx context.Context, chatID, uploadID string, total int64) (context.Context, func(msgID string)) {
	if uploadID == "" || s.Hub == nil {
		return ctx, func(string) {}
	}
	var mu sync.Mutex
	var lastEmit time.Time
	var lastSent int64 = -1
	publish := func(stage string, uploaded, tot int64, msgID string) {
		ev := map[string]any{
			"uploadId": uploadID,
			"chatId":   chatID,
			"stage":    stage,
			"uploaded": uploaded,
			"total":    tot,
		}
		if msgID != "" {
			ev["msgId"] = msgID
		}
		s.Hub.Publish("upload", ev)
	}
	publish("network", 0, total, "")
	ctx = network.WithUploadProgress(ctx, func(uploaded, tot int64) {
		if tot <= 0 {
			tot = total
		}
		now := time.Now()
		mu.Lock()
		done := tot > 0 && uploaded >= tot
		if !done && uploaded == lastSent {
			mu.Unlock()
			return
		}
		if !done && now.Sub(lastEmit) < 120*time.Millisecond {
			mu.Unlock()
			return
		}
		lastEmit = now
		lastSent = uploaded
		mu.Unlock()
		stage := "network"
		if done {
			stage = "finalizing"
		}
		publish(stage, uploaded, tot, "")
	})
	return ctx, func(msgID string) {
		if msgID != "" {
			publish("done", total, total, msgID)
		}
	}
}

func (s *Server) mediaPath(chatID, msgID string) string {
	sum := sha256.Sum256([]byte(chatID + "\x00" + msgID))
	return filepath.Join(s.MediaDir, hex.EncodeToString(sum[:16]))
}

// download fills the cache file at path with what fetch writes (via a temporary file, so a
// failed download leaves nothing behind).
func (s *Server) download(path string, fetch func(w io.Writer) error) error {
	if err := os.MkdirAll(s.MediaDir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.MediaDir, "dl-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // no-op after a successful rename
	err = fetch(tmp)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// media serves a message's photo/video/audio/file. It is downloaded from the network on
// first request and cached in MediaDir, so later views (and seeking in videos) are local.
func (s *Server) media(w http.ResponseWriter, r *http.Request) {
	m, path, status, err := s.ensureMedia(r.Context(), r.PathValue("id"), r.PathValue("mid"))
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	if m.Mime != "" {
		w.Header().Set("Content-Type", m.Mime)
	}
	if m.FileName != "" {
		w.Header().Set("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": m.FileName}))
	}
	w.Header().Set("Cache-Control", "private, max-age=604800")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// downloaded files are untrusted: never let them run scripts on this origin
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'")
	http.ServeFile(w, r, path)
}

// ensureMedia makes sure a message's file is in the media cache (downloading it from the network
// the first time) and returns the message and the cache path; on failure, an HTTP status and the error.
func (s *Server) ensureMedia(ctx context.Context, chatID, msgID string) (store.Message, string, int, error) {
	m, err := s.Store.Message(chatID, msgID)
	if err != nil || m.Media == "" {
		return store.Message{}, "", http.StatusNotFound, errors.New("no media for this message")
	}
	path := s.mediaPath(chatID, msgID)
	if _, err := os.Stat(path); err != nil {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
		defer cancel()
		err := s.download(path, func(out io.Writer) error {
			c, err := clientOf[network.Client](s, chatID, "")
			if err != nil {
				return err
			}
			return c.DownloadMedia(ctx, m, out)
		})
		if err != nil {
			log.Printf("media %s/%s: %v", chatID, msgID, err)
			return store.Message{}, "", statusUpstream, errors.New("download failed: " + err.Error())
		}
	}
	return m, path, 0, nil
}

// stickers lists stickers for the picker: ?q= searches, ?cat= lists a pack, neither gives recently used ones.
func (s *Server) stickers(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	c, err := clientOf[network.StickerSource](s, id, "this chat's network has no stickers")
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	q, cat := strings.TrimSpace(r.URL.Query().Get("q")), r.URL.Query().Get("cat")
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	list, err := c.StickerList(ctx, id, q, cat)
	reply(w, list, err, statusUpstream)
}

// stickerImage serves a sticker's picture for the picker, cached in MediaDir (?info: the sticker's
// details instead, when the network has them).
func (s *Server) stickerImage(w http.ResponseWriter, r *http.Request) {
	c, err := clientOf[network.StickerSource](s, r.PathValue("id"), "this chat's network has no stickers")
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	sid := r.PathValue("sid")
	if r.URL.Query().Has("info") {
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		info, err := c.StickerDetails(ctx, sid)
		status := statusUpstream
		if errors.Is(err, network.ErrBadSticker) {
			status = http.StatusBadRequest
		}
		reply(w, info, err, status)
		return
	}
	path := s.mediaPath(c.StickerCache(), sid)
	if _, err := os.Stat(path); err != nil {
		ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
		defer cancel()
		err := s.download(path, func(out io.Writer) error { return c.StickerPicture(ctx, sid, out) })
		if errors.Is(err, network.ErrBadSticker) {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err != nil {
			http.Error(w, "sticker: "+err.Error(), statusUpstream)
			return
		}
	}
	w.Header().Set("Cache-Control", "private, max-age=2592000")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	http.ServeFile(w, r, path)
}

// sendSticker sends the sticker the picker chose; the JSON body is the network's own sticker reference.
func (s *Server) sendSticker(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	c, err := clientOf[network.StickerSource](s, id, "this chat's network has no stickers")
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	if err != nil || len(body) == 0 {
		http.Error(w, "no sticker", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	m, err := c.SendStickerJSON(ctx, id, body)
	if errors.Is(err, network.ErrBadSticker) {
		http.Error(w, "no sticker", http.StatusBadRequest)
		return
	}
	if err == nil {
		note(r, "msgId", m.ID)
	}
	reply(w, m, err, statusUpstream)
}
