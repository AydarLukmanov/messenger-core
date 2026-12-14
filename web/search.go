// Chat-list power features: cross-chat search, live presence (online/typing), and unread mentions.
package web

import (
	"net/http"
	"strconv"

	"messenger/network"
	"messenger/store"
)

func (s *Server) searchRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/search", s.searchAll)
	mux.HandleFunc("GET /api/presence", s.presenceNow)
	mux.HandleFunc("GET /api/mentions", s.unreadMentions)
}

// searchAll: GET /api/search?q=&network=&account=&before=&beforeSeq=&limit=
func (s *Server) searchAll(w http.ResponseWriter, r *http.Request) {
	v := r.URL.Query()
	sq := store.SearchQuery{Space: v.Get("space"), Q: v.Get("q"), Network: v.Get("network"), Account: v.Get("account")}
	sq.Before, _ = strconv.ParseInt(v.Get("before"), 10, 64)
	sq.BeforeSeq, _ = strconv.ParseInt(v.Get("beforeSeq"), 10, 64)
	sq.Limit, _ = strconv.Atoi(v.Get("limit"))
	items, err := s.Store.SearchAll(sq)
	reply(w, items, err, http.StatusInternalServerError)
}

// mentionHandles returns how an account's user is @-mentioned in message text: handles the network
// pushed (Telegram "@username", recorded at login) and those it knows (network.MentionHandler).
func (s *Server) mentionHandles(account string) []string {
	var hs []string
	if h := network.Presence.Handles(account); len(h) > 0 {
		hs = append(hs, h...)
	}
	acc, err := s.Accts.Get(account, "")
	if err != nil || acc.Client == nil {
		return hs
	}
	if c, ok := acc.Client.(network.MentionHandler); ok {
		hs = append(hs, c.MentionHandles()...)
	}
	return hs
}

// unreadMentions: GET /api/mentions -> {chatId: count} for group chats where unread messages mention us.
func (s *Server) unreadMentions(w http.ResponseWriter, r *http.Request) {
	m, err := s.Store.UnreadMentions(s.mentionHandles, network.Presence.TgMentions())
	reply(w, m, err, http.StatusInternalServerError)
}

// presenceNow: GET /api/presence -> who is online / typing right now (Telegram).
func (s *Server) presenceNow(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, network.Presence.Snapshot())
}
