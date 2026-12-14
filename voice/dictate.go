// Live 🗣 dictation and clip transcription over HTTP: the browser's microphone PCM goes to the chosen
// speech-to-text provider (asr.go) and the words come back as they are heard; each dictation is saved.
package voice

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// transcribeRate is the sample rate audio files are decoded to (16 kHz mono s16le).
const transcribeRate = 16000

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// GET /api/dictate?rate=48000[&lang=ru][&src=composer][&preview=1] (WebSocket, same origin only): speech → text.
// Browser → server: binary = mono s16le PCM at rate; {"type":"end"} when the talk ends.
// Server → browser: {"type":"ready"}, {"type":"partial",id,text} (the utterance so far),
// {"type":"final",id,text} (one finished utterance), {"type":"done"} after "end", {"type":"error",error}.
func (h *Handler) dictate(w http.ResponseWriter, r *http.Request) {
	rate, _ := strconv.Atoi(r.URL.Query().Get("rate"))
	if rate < 8000 || rate > 96000 {
		rate = 48000
	}
	lang := r.URL.Query().Get("lang")
	src := r.URL.Query().Get("src")
	if len(src) > 20 {
		src = src[:20]
	}
	if r.Header.Get("Origin") == "" {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	ws, err := websocket.Accept(w, r, nil) // nil options: the Origin must match the Host
	if err != nil {
		return
	}
	ws.SetReadLimit(1 << 20)
	defer ws.Close(websocket.StatusNormalClosure, "")
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Minute)
	defer cancel()
	var wmu sync.Mutex
	toBrowser := func(v any) {
		b, _ := json.Marshal(v)
		wctx, c := context.WithTimeout(ctx, 5*time.Second)
		defer c()
		wmu.Lock()
		defer wmu.Unlock()
		_ = ws.Write(wctx, websocket.MessageText, b)
	}
	fail := func(msg string) {
		log.Printf("dictate: %s", msg)
		toBrowser(map[string]string{"type": "error", "error": msg})
	}
	p, err := h.provider()
	if err != nil {
		fail(err.Error())
		return
	}

	recStore := h.Store
	if r.URL.Query().Get("preview") == "1" {
		recStore = nil
	}
	rec := newDictationRecord(recStore, src) // saved as it is heard (dictations.go), unless preview-only
	defer rec.save()

	// browser → provider: audio until {"type":"end"} (the channel closes) or the browser leaves (ctx ends)
	audio := make(chan []byte, 4096)
	got, t0 := 0, time.Now()
	go func() {
		defer cancel()
		ended := false
		for {
			typ, b, err := ws.Read(ctx)
			if err != nil {
				if !ended {
					return
				}
				<-ctx.Done()
				return
			}
			if ended {
				continue
			}
			if typ == websocket.MessageBinary {
				got += len(b)
				select {
				case audio <- b:
				default: // the provider fell far behind: drop rather than block the socket
				}
				continue
			}
			var m struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(b, &m) == nil && m.Type == "end" {
				ended = true
				close(audio)
			}
		}
	}()

	d := &Dictation{Rate: rate, Lang: lang, Audio: audio,
		Ready: func() { toBrowser(map[string]string{"type": "ready"}) },
		Partial: func(id, text string) {
			text = strings.TrimSpace(text)
			rec.update(id, text, false)
			toBrowser(map[string]string{"type": "partial", "id": id, "text": text})
		},
		Final: func(id, text string) {
			text = strings.TrimSpace(text)
			rec.update(id, text, true)
			toBrowser(map[string]string{"type": "final", "id": id, "text": text})
		},
	}
	log.Printf("dictate[%s]: started (rate %d, lang %q)", p.ID(), rate, lang)
	err = p.Dictate(ctx, d)
	switch {
	case err == nil || errors.Is(err, ErrNoSpeech):
		toBrowser(map[string]string{"type": "done"})
	case ctx.Err() != nil: // the browser left
	default:
		fail(err.Error())
	}
	log.Printf("dictate[%s]: stopped (%d KB of audio in %s)", p.ID(), got/1024, time.Since(t0).Round(time.Second))
}

// POST /api/dictate/transcribe?src=composer[&lang=ru]: non-streaming speech → text of one recording.
// Expects multipart/form-data with field "file" (webm/mp4/ogg/wav).
// Saves the result in the dictations history and returns {"text": "..."}.
func (h *Handler) dictateTranscribe(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 50<<20)
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		http.Error(w, "could not read audio upload: "+err.Error(), http.StatusBadRequest)
		return
	}
	f, hdr, err := r.FormFile("file")
	if err != nil {
		http.Error(w, "missing audio file", http.StatusBadRequest)
		return
	}
	defer f.Close()
	audio, err := io.ReadAll(f)
	if err != nil {
		http.Error(w, "could not read audio file: "+err.Error(), http.StatusBadRequest)
		return
	}
	if len(audio) == 0 {
		http.Error(w, "empty audio", http.StatusBadRequest)
		return
	}
	filename := hdr.Filename
	if filename == "" {
		filename = "audio.webm"
	}
	ctype := strings.TrimSpace(strings.Split(hdr.Header.Get("Content-Type"), ";")[0])
	if ctype == "" || ctype == "application/octet-stream" {
		switch strings.ToLower(filepath.Ext(filename)) {
		case ".mp4", ".m4a":
			ctype = "audio/mp4"
		case ".ogg", ".opus":
			ctype = "audio/ogg"
		case ".wav":
			ctype = "audio/wav"
		default:
			ctype = "audio/webm"
		}
	}
	src := r.URL.Query().Get("src")
	if len(src) > 20 {
		src = src[:20]
	}
	lang := strings.TrimSpace(r.URL.Query().Get("lang"))

	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	t0 := time.Now()
	var text string
	p, err := h.provider()
	if err == nil {
		text, err = p.TranscribeClip(ctx, audio, filename, ctype, lang)
		if errors.Is(err, ErrNoSpeech) {
			text, err = "", nil
		}
	}
	if err != nil {
		log.Printf("dictate[batch]: %v", err)
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	log.Printf("dictate[batch %s]: %d KB (%s) → %d chars in %s", p.ID(), len(audio)/1024, ctype, len(text), time.Since(t0).Round(time.Millisecond))
	if text != "" {
		rec := newDictationRecord(h.Store, src)
		rec.update("0", text, true)
	}
	writeJSON(w, map[string]string{"text": text})
}

// FFmpegPath finds ffmpeg even when launchd's PATH lacks Homebrew.
func FFmpegPath() (string, error) {
	if p, err := exec.LookPath("ffmpeg"); err == nil {
		return p, nil
	}
	for _, p := range []string{"/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"} {
		if _, err := os.Stat(p); err == nil {
			return p, nil
		}
	}
	return "", errors.New("ffmpeg not found")
}
