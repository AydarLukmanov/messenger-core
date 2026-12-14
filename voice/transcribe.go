// Voice-message transcription: a chat's voice/audio file → the chosen speech-to-text provider (asr.go).
// The text is cached next to the media file (<mediaPath>.txt), so each message is transcribed once.
package voice

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

var transcribeMu sync.Map // chat+msg → *sync.Mutex: one transcription per message at a time

// GET  /api/chats/{id}/messages/{mid}/transcript: the cached text, or 404.
// POST /api/chats/{id}/messages/{mid}/transcript: transcribe (if not cached) and return {"text"}.
func (h *Handler) transcript(w http.ResponseWriter, r *http.Request) {
	chatID, msgID := r.PathValue("id"), r.PathValue("mid")
	txtPath := h.MediaPath(chatID, msgID) + ".txt"
	if b, err := os.ReadFile(txtPath); err == nil {
		writeJSON(w, map[string]string{"text": string(b)})
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "not transcribed", http.StatusNotFound)
		return
	}
	mu, _ := transcribeMu.LoadOrStore(chatID+"\x00"+msgID, &sync.Mutex{})
	mu.(*sync.Mutex).Lock()
	defer mu.(*sync.Mutex).Unlock()
	if b, err := os.ReadFile(txtPath); err == nil { // done by a parallel request
		writeJSON(w, map[string]string{"text": string(b)})
		return
	}
	m, path, status, err := h.EnsureMedia(r.Context(), chatID, msgID)
	if err == nil && m.Media != "voice" && m.Media != "audio" && m.Media != "video" && !strings.HasPrefix(m.Mime, "audio/") {
		status, err = http.StatusBadRequest, errors.New("not a voice or audio message")
	}
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	t0 := time.Now()
	var text string
	p, err := h.provider()
	if err == nil {
		text, err = p.TranscribeFile(ctx, path, m.Mime, r.URL.Query().Get("lang"))
	}
	if err != nil {
		log.Printf("transcribe %s/%s: %v", chatID, msgID, err)
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	log.Printf("transcribe %s/%s: %d chars in %s", chatID, msgID, len(text), time.Since(t0).Round(time.Millisecond))
	_ = os.WriteFile(txtPath, []byte(text), 0o600)
	writeJSON(w, map[string]string{"text": text})
}
