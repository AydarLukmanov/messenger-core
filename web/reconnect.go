// Account reconnect handler: skips backoff or restarts a stuck network connection on demand.
package web

import (
	"net/http"

	"messenger/network"
)

// POST /api/accounts/{acct}/reconnect: "Reconnect" in the UI. Each network reconnects by itself after
// a network error; this skips the wait (or restarts a stuck connection) right now.
func (s *Server) reconnectAccount(w http.ResponseWriter, r *http.Request) {
	acc, err := s.Accts.Get(r.PathValue("acct"), "")
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	c, ok := acc.Client.(network.Reconnecter)
	if !ok {
		http.Error(w, "this account can't reconnect from here", http.StatusConflict)
		return
	}
	if err := c.Reconnect(); err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	writeJSON(w, okReply)
}
