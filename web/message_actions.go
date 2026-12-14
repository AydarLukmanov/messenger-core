// Message actions over HTTP: delete and forward (native or cross-account copy) for one or more messages.
package web

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"messenger/accounts"
	"messenger/network"
	"messenger/store"
)

const maxActionIDs = 100

func (s *Server) msgActionRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/chats/{id}/delete", s.deleteMessages)
	mux.HandleFunc("POST /api/chats/{id}/forward", s.forwardMessages)
}

type msgIDsBody struct {
	IDs         []string `json:"ids"`
	ForEveryone bool     `json:"forEveryone"`
	To          string   `json:"to"`
	Topic       int      `json:"topic"`
}

func readIDs(r *http.Request) (msgIDsBody, error) {
	var b msgIDsBody
	if err := readJSON(r, &b); err != nil {
		return b, err
	}
	seen := map[string]bool{}
	ids := b.IDs[:0]
	for _, id := range b.IDs {
		if id = strings.TrimSpace(id); id != "" && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	b.IDs = ids
	if len(ids) == 0 {
		return b, errors.New("no messages given")
	}
	if len(ids) > maxActionIDs {
		return b, fmt.Errorf("at most %d messages at once", maxActionIDs)
	}
	return b, nil
}

// localOnlyID: messages that never reached the network (failed sends, IDs we had to make up).
func localOnlyID(id string) bool {
	return strings.HasPrefix(id, "pending-") || strings.HasPrefix(id, "local-")
}

func (s *Server) deleteMessages(w http.ResponseWriter, r *http.Request) {
	chatID := r.PathValue("id")
	b, err := readIDs(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	note(r, "count", len(b.IDs))
	note(r, "forEveryone", b.ForEveryone)
	var remote []string
	for _, id := range b.IDs {
		if !localOnlyID(id) {
			remote = append(remote, id)
		}
	}
	warning := ""
	if len(remote) > 0 {
		c, err := clientOf[network.Deleter](s, chatID, "messages of this network can't be deleted here")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
		defer cancel()
		if warning, err = c.DeleteMessages(ctx, chatID, remote, b.ForEveryone); err != nil {
			http.Error(w, err.Error(), statusUpstream)
			return
		}
	}
	deleted, err := s.Store.DeleteMessages(chatID, b.IDs)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	network.PublishDeleted(s.Hub, chatID, deleted, "")
	writeJSON(w, map[string]any{"deleted": deleted, "warning": warning})
}

func (s *Server) forwardMessages(w http.ResponseWriter, r *http.Request) {
	from := r.PathValue("id")
	b, err := readIDs(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if _, err := s.Store.Chat(b.To); err != nil {
		http.Error(w, "the chat to forward to wasn't found", http.StatusBadRequest)
		return
	}
	note(r, "count", len(b.IDs))
	note(r, "to", b.To)
	// in chat order, like the messages were written
	msgs := make([]store.Message, 0, len(b.IDs))
	for _, id := range b.IDs {
		if localOnlyID(id) {
			continue
		}
		m, err := s.Store.Message(from, id)
		if err != nil {
			http.Error(w, "message not found: "+id, http.StatusNotFound)
			return
		}
		msgs = append(msgs, m)
	}
	if len(msgs) == 0 {
		http.Error(w, "nothing to forward (unsent messages can't be forwarded)", http.StatusBadRequest)
		return
	}
	slices.SortStableFunc(msgs, func(a, b store.Message) int { return int(a.TS - b.TS) })
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()

	if accounts.AccountOf(from) == accounts.AccountOf(b.To) {
		if c, err := clientOf[network.Forwarder](s, from, ""); err == nil {
			ids := make([]string, len(msgs))
			for i, m := range msgs {
				ids[i] = m.ID
			}
			out, err := c.Forward(ctx, from, ids, b.To, b.Topic)
			if err != nil {
				http.Error(w, err.Error(), statusUpstream)
				return
			}
			writeJSON(w, map[string]any{"messages": nonNil(out), "skipped": []string{}, "native": true})
			return
		}
	}
	out, skipped, err := s.forwardCopies(ctx, msgs, b.To, b.Topic)
	if err != nil && len(out) == 0 {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	if err != nil {
		skipped = append(skipped, err.Error())
	}
	writeJSON(w, map[string]any{"messages": nonNil(out), "skipped": skipped, "native": false})
}

func nonNil(m []store.Message) []store.Message {
	if m == nil {
		return []store.Message{}
	}
	return m
}

// mediaCaption is a media message's own caption: its text without the "📷 Photo"-style label.
func mediaCaption(m store.Message) string {
	t := strings.TrimSpace(m.Text)
	labels := []string{"📷 Photo", "🎥 Video", "🎤 Voice message", "🎵 Audio", "📎 File", "🏷️ Sticker"}
	if m.FileName != "" {
		labels = append(labels, "📄 "+m.FileName, "📎 "+m.FileName)
	}
	for _, l := range labels {
		if strings.HasPrefix(t, l) {
			return strings.TrimSpace(t[len(l):])
		}
	}
	return t
}

// forwardCopies sends each message again into chat to (text, picture or file). It stops at the first
// failure; messages that the target can't take are skipped with a reason.
func (s *Server) forwardCopies(ctx context.Context, msgs []store.Message, to string, topic int) (out []store.Message, skipped []string, err error) {
	target, err := clientOf[network.Client](s, to, "")
	if err != nil {
		return nil, nil, err
	}
	skipped = []string{}
	for _, m := range msgs {
		if m.Media == "" || m.Media == "sticker" {
			if m.Media == "sticker" {
				skipped = append(skipped, "a sticker (stickers only forward within the same account)")
				continue
			}
			sent, err := target.Send(ctx, to, m.Text, topic, "")
			if err != nil {
				return out, skipped, err
			}
			out = append(out, sent)
			continue
		}
		sent, why, err := s.forwardMedia(ctx, m, to, topic, target)
		if err != nil {
			return out, skipped, err
		}
		if why != "" {
			skipped = append(skipped, why)
			continue
		}
		out = append(out, sent)
	}
	return out, skipped, nil
}

// forwardMedia downloads a message's picture/file and sends it to chat to. why explains a skip.
func (s *Server) forwardMedia(ctx context.Context, m store.Message, to string, topic int, target network.Client) (sent store.Message, why string, err error) {
	what := m.Media
	if m.FileName != "" {
		what = m.FileName
	}
	img, canImg := target.(network.ImageSender)
	file, canFile := target.(network.FileSender)
	if !canImg && !canFile {
		return sent, what + " (this chat can only receive text from here)", nil
	}
	src, err := clientOf[network.Client](s, m.ChatID, "")
	if err != nil {
		return sent, "", err
	}
	var buf bytes.Buffer
	lw := &limitWriter{w: &buf, n: maxFileBytes}
	if err := src.DownloadMedia(ctx, m, lw); err != nil {
		if errors.Is(err, errTooLarge) {
			return sent, what + " (larger than 50 MB)", nil
		}
		return sent, "", fmt.Errorf("download %s: %w", what, err)
	}
	data := buf.Bytes()
	mimeType := m.Mime
	if mimeType == "" {
		mimeType = http.DetectContentType(data)
	}
	caption := mediaCaption(m)
	if strings.HasPrefix(mimeType, "image/") && m.Media != "document" && canImg {
		sent, err = img.SendImage(ctx, to, data, mimeType, caption, topic, "")
		if err == nil || !canFile {
			return sent, "", err
		}
		log.Printf("forward %s as picture: %v; sending as file", what, err)
	}
	if !canFile {
		return sent, what + " (this chat can only receive pictures from here)", nil
	}
	name := m.FileName
	if name == "" {
		name = m.Media + extFor(mimeType)
	}
	sent, err = file.SendFile(ctx, to, data, name, mimeType, caption, topic, "")
	return sent, "", err
}

func extFor(mimeType string) string {
	switch strings.SplitN(mimeType, ";", 2)[0] {
	case "image/jpeg":
		return ".jpg"
	case "image/png":
		return ".png"
	case "image/webp":
		return ".webp"
	case "video/mp4":
		return ".mp4"
	case "audio/ogg":
		return ".ogg"
	case "audio/mpeg":
		return ".mp3"
	case "application/pdf":
		return ".pdf"
	}
	return ""
}

var errTooLarge = errors.New("too large")

// limitWriter fails once more than n bytes are written.
type limitWriter struct {
	w io.Writer
	n int
}

func (l *limitWriter) Write(p []byte) (int, error) {
	if len(p) > l.n {
		return 0, errTooLarge
	}
	l.n -= len(p)
	return l.w.Write(p)
}
