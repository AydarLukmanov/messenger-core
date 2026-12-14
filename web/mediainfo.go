// Media metadata handler: reports cached or known file size without downloading the file.
package web

import (
	"net/http"
	"os"

	"messenger/network"
)

// mediaInfo tells the UI a message's file size without downloading it, when known:
// the cached copy's size, or what the network said about the file (network.FileLengther). {} when unknown.
func (s *Server) mediaInfo(w http.ResponseWriter, r *http.Request) {
	chatID, msgID := r.PathValue("id"), r.PathValue("mid")
	m, err := s.Store.Message(chatID, msgID)
	if err != nil || m.Media == "" {
		http.Error(w, "no media for this message", http.StatusNotFound)
		return
	}
	info := map[string]any{}
	if st, err := os.Stat(s.mediaPath(chatID, msgID)); err == nil {
		info["size"], info["cached"] = st.Size(), true
	} else if c, err := clientOf[network.FileLengther](s, chatID, ""); err == nil {
		if n := c.FileLength(m); n > 0 {
			info["size"] = n
		}
	}
	w.Header().Set("Cache-Control", "private, max-age=60")
	writeJSON(w, info)
}
