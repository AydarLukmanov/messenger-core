// Voice note upload handler: converts recordings to Ogg/Opus and sends them via any network with network.VoiceSender.
package web

import (
	"context"
	"io"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"messenger/network"
	"messenger/voice"
)

const maxVoiceBytes = 20 << 20

// sendVoice handles a recorded voice note (called from sendImage after ParseMultipartForm).
func (s *Server) sendVoice(w http.ResponseWriter, r *http.Request, id string) {
	f, _, err := r.FormFile("voice")
	if err != nil {
		http.Error(w, "no recording", http.StatusBadRequest)
		return
	}
	data, err := io.ReadAll(io.LimitReader(f, maxVoiceBytes+1))
	f.Close()
	if err != nil || len(data) == 0 || len(data) > maxVoiceBytes {
		http.Error(w, "recording too large or empty", http.StatusBadRequest)
		return
	}
	c, err := clientOf[network.VoiceSender](s, id, "voice messages can't be sent to this network")
	if err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()
	ogg, secs, err := voice.ToOggOpus(ctx, data)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	seconds := int(math.Round(secs))
	if seconds <= 0 { // the recorder's own count when the file doesn't say
		seconds, _ = strconv.Atoi(r.FormValue("seconds"))
	}
	seconds = max(seconds, 1)
	topic, _ := strconv.Atoi(r.FormValue("topic"))
	replyTo := strings.TrimSpace(r.FormValue("replyTo"))
	m, err := c.SendVoice(ctx, id, ogg, seconds, voice.ParseLevels(r.FormValue("waveform")), topic, replyTo)
	if err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	// cache our own copy so it plays without downloading it back
	if err := os.MkdirAll(s.MediaDir, 0o700); err == nil {
		_ = os.WriteFile(s.mediaPath(m.ChatID, m.ID), ogg, 0o600)
	}
	note(r, "msgId", m.ID)
	writeJSON(w, m)
}
