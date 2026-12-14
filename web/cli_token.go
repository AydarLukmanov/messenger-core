// Local msg CLI bearer token auth for media download and outgoing message queueing.
package web

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// The msg CLI (cmd/msg) reads data/app.db directly, but a file that isn't in the media cache yet
// can only be downloaded by this server (it holds the network sessions). msg asks for it with the
// token in data/cli-token: whoever can read that file can read data/ (all sessions) anyway.
// The token opens only GET /api/cli/media and POST /api/cli/outgoing[/{id}/discard|edit] (queue, take back or
// rewrite a message for the user to approve; it never sends), only from this machine and not through a proxy or tunnel.

const cliTokenFile = "cli-token"

// LoadCLIToken reads data/cli-token, creating it (0600) the first time.
func LoadCLIToken(dataDir string) string {
	p := filepath.Join(dataDir, cliTokenFile)
	if b, err := os.ReadFile(p); err == nil && len(strings.TrimSpace(string(b))) >= 32 {
		return strings.TrimSpace(string(b))
	}
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return ""
	}
	t := hex.EncodeToString(b[:])
	if err := os.WriteFile(p, []byte(t+"\n"), 0o600); err != nil {
		return ""
	}
	return t
}

// cliAllowed: the right bearer token, from a loopback peer, with no proxy/tunnel headers.
func (s *Server) cliAllowed(r *http.Request) bool {
	if s.CLIToken == "" {
		return false
	}
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || !constantEqual(tok, s.CLIToken) {
		return false
	}
	for _, h := range []string{"X-Forwarded-For", "Forwarded", "Cf-Connecting-Ip", "Tailscale-User-Login"} {
		if r.Header.Get(h) != "" {
			return false
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// cliMedia: GET /api/cli/media?chat=<chat id>&id=<message id> → {"path","mime","name","size"}
// after making sure the file is in the media cache. Query parameters, not path segments, because
// email message ids contain '/'.
func (s *Server) cliMedia(w http.ResponseWriter, r *http.Request) {
	if !s.cliAllowed(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	m, path, status, err := s.ensureMedia(r.Context(), r.URL.Query().Get("chat"), r.URL.Query().Get("id"))
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	var size int64
	if st, err := os.Stat(path); err == nil {
		size = st.Size()
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"path": path, "mime": m.Mime, "name": m.FileName, "size": size})
}
