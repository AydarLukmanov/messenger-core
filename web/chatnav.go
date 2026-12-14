// In-chat navigation: pinned messages, unread mentions, jump to date, newer messages, and polls.
package web

import (
	"context"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"messenger/accounts"
	"messenger/network"
	"messenger/store"
)

func (s *Server) chatNavRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/chats/{id}/pins", s.chatPins)
	mux.HandleFunc("POST /api/chats/{id}/messages/{mid}/pin", s.pinMessage)
	mux.HandleFunc("GET /api/chats/{id}/mentions", s.chatMentions)
	mux.HandleFunc("GET /api/chats/{id}/date", s.chatDate)
	mux.HandleFunc("GET /api/chats/{id}/newer", s.newerMessages)
	mux.HandleFunc("GET /api/chats/{id}/messages/{mid}/poll", s.getPoll)
	mux.HandleFunc("POST /api/chats/{id}/messages/{mid}/poll", s.votePoll)
}

func init() {
	commandKinds["POST /api/chats/{id}/messages/{mid}/pin"] = "message.pin"
	commandKinds["POST /api/chats/{id}/messages/{mid}/poll"] = "message.vote"
}

// pinnedMsg is a pinned message for the pinned bar.
type pinnedMsg struct {
	store.Message
	PinUntil int64 `json:"pinUntil,omitempty"` // unix seconds the pin lapses (WhatsApp)
	Missing  bool  `json:"missing,omitempty"`  // the message itself is not stored in this app
}

func topicOf(r *http.Request) int {
	t, _ := strconv.Atoi(r.URL.Query().Get("topic"))
	return t
}

// pinSupport tells whether messages of a chat can be pinned from here, and if not, why.
func (s *Server) pinSupport(chatID string) (bool, string) {
	if strings.HasSuffix(chatID, ":status@broadcast") {
		return false, "Status updates can't be pinned"
	}
	if _, err := clientOf[network.MsgPinner](s, chatID, ""); err != nil {
		return false, "This messenger has no pinned messages"
	}
	return true, ""
}

// pinsFetched: when each chat's (chatID#topic) pins were last read from the network; live updates keep them current in between.
var pinsFetched sync.Map

// pinsStale tells whether a chat's pins should be read from the network again (at most every 5 minutes unless fresh).
func pinsStale(chatID string, topic int, fresh bool) bool {
	key := chatID + "#" + strconv.Itoa(topic)
	if t, ok := pinsFetched.Load(key); ok && !fresh && time.Since(t.(time.Time)) < 5*time.Minute {
		return false
	}
	pinsFetched.Store(key, time.Now())
	return true
}

// chatPins: GET /api/chats/{id}/pins?topic= → {pins: [...] newest pin first, canPin, why}
func (s *Server) chatPins(w http.ResponseWriter, r *http.Request) {
	id, topic := r.PathValue("id"), topicOf(r)
	var refs []store.PinRef
	fromNet := false
	if c, err := clientOf[network.PinLister](s, id, ""); err == nil && pinsStale(id, topic, r.URL.Query().Get("fresh") != "") {
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		ids, err := c.PinnedMessages(ctx, id, topic)
		cancel()
		if err != nil {
			log.Printf("%s: pinned messages of %s: %v", accounts.AccountOf(id), id, err)
		} else if topic > 0 { // a topic's pins: shown as they are, the chat's stored list stays whole
			fromNet = true
			for _, mid := range ids {
				refs = append(refs, store.PinRef{MsgID: mid})
			}
		} else if err := s.Store.ReplacePins(id, ids); err != nil {
			log.Printf("store pins: %v", err)
		}
	}
	if !fromNet {
		var err error
		if refs, err = s.Store.Pins(id); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	out := []pinnedMsg{}
	for _, p := range refs {
		m, err := s.Store.Message(id, p.MsgID)
		pm := pinnedMsg{Message: m, PinUntil: p.Until}
		if err != nil {
			pm = pinnedMsg{Message: store.Message{ChatID: id, ID: p.MsgID}, PinUntil: p.Until, Missing: true}
		}
		if topic > 0 && !fromNet && pm.Topic != topic && !pm.Missing {
			continue
		}
		pm.Raw = nil
		out = append(out, pm)
	}
	can, why := s.pinSupport(id)
	writeJSON(w, map[string]any{"pins": out, "canPin": can, "why": why})
}

// pinMessage: POST /api/chats/{id}/messages/{mid}/pin {unpin}
func (s *Server) pinMessage(w http.ResponseWriter, r *http.Request) {
	id, mid := r.PathValue("id"), r.PathValue("mid")
	var body struct {
		Unpin bool `json:"unpin"`
	}
	_ = readJSON(r, &body)
	if ok, why := s.pinSupport(id); !ok {
		http.Error(w, why, http.StatusBadRequest)
		return
	}
	c, err := clientOf[network.MsgPinner](s, id, "pinning is not supported here")
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	note(r, "unpin", body.Unpin)
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	if err := c.PinMessage(ctx, id, mid, body.Unpin); err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	s.Hub.Publish("pins", map[string]any{"chatId": id})
	writeJSON(w, map[string]any{"ok": true})
}

// chatMentions: GET /api/chats/{id}/mentions?unread=N&topic= → the unread messages (of the newest N incoming)
// that mention us or reply to us, oldest first.
func (s *Server) chatMentions(w http.ResponseWriter, r *http.Request) {
	id, topic := r.PathValue("id"), topicOf(r)
	n, _ := strconv.Atoi(r.URL.Query().Get("unread"))
	start, err := s.Store.UnreadWindowStart(id, topic, min(n, 2000))
	if err != nil || start == 0 {
		writeJSON(w, []store.MsgRef{})
		return
	}
	refs, err := s.Store.MentionsSince(id, topic, start, network.Presence.Handles(accounts.AccountOf(id)))
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if c, err := clientOf[network.MentionLister](s, id, ""); err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		more, err := c.UnreadMentionIDs(ctx, id, topic)
		cancel()
		if err != nil {
			log.Printf("%s: unread mentions of %s: %v", accounts.AccountOf(id), id, err)
		}
		refs = mergeRefs(refs, more, start)
	}
	writeJSON(w, refs)
}

// mergeRefs adds the refs of more from ts start on to refs, without duplicates, sorted by time.
func mergeRefs(refs, more []store.MsgRef, start int64) []store.MsgRef {
	seen := map[string]bool{}
	for _, r := range refs {
		seen[r.ID] = true
	}
	for _, r := range more {
		if r.TS >= start && !seen[r.ID] {
			seen[r.ID] = true
			refs = append(refs, r)
		}
	}
	sort.SliceStable(refs, func(i, j int) bool { return refs[i].TS < refs[j].TS })
	return refs
}

// chatDate: GET /api/chats/{id}/date?ts=&topic= → {id, ts} of the first message at or after ts
// (or the last one before it), loading that part of the history from the network where it can.
func (s *Server) chatDate(w http.ResponseWriter, r *http.Request) {
	id, topic := r.PathValue("id"), topicOf(r)
	ts, _ := strconv.ParseInt(r.URL.Query().Get("ts"), 10, 64)
	if ts <= 0 {
		http.Error(w, "missing ts", http.StatusBadRequest)
		return
	}
	if c, err := clientOf[network.DateFetcher](s, id, ""); err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		if err := c.FetchAroundDate(ctx, id, topic, ts); err != nil {
			log.Printf("%s: history of %s at %d: %v", accounts.AccountOf(id), id, ts, err)
		}
		cancel()
	}
	m, err := s.Store.MessageAtOrAfter(id, topic, ts)
	if err != nil {
		http.Error(w, "no messages stored for this chat", http.StatusNotFound)
		return
	}
	writeJSON(w, store.MsgRef{ID: m.ID, TS: m.TS})
}

// newerMessages: GET /api/chats/{id}/newer?after=<message id>&topic= → up to 50 messages after it, oldest first
// (an empty list: the end of the chat).
func (s *Server) newerMessages(w http.ResponseWriter, r *http.Request) {
	id, topic, after := r.PathValue("id"), topicOf(r), r.URL.Query().Get("after")
	if after == "" {
		http.Error(w, "missing after", http.StatusBadRequest)
		return
	}
	if c, err := clientOf[network.NewerFetcher](s, id, ""); err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		if err := c.FetchNewer(ctx, id, topic, after); err != nil {
			log.Printf("%s: newer messages of %s: %v", accounts.AccountOf(id), id, err)
		}
		cancel()
	}
	msgs, err := s.Store.MessagesAfter(id, topic, after, 50)
	reply(w, msgs, err, http.StatusInternalServerError)
}

// getPoll: GET /api/chats/{id}/messages/{mid}/poll → PollInfo
func (s *Server) getPoll(w http.ResponseWriter, r *http.Request) {
	c, err := clientOf[network.PollClient](s, r.PathValue("id"), "polls of this network can't be shown here")
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	p, err := c.Poll(ctx, r.PathValue("id"), r.PathValue("mid"))
	reply(w, p, err, statusUpstream)
}

// votePoll: POST /api/chats/{id}/messages/{mid}/poll {options: [index…]} (empty: take the vote back) → PollInfo
func (s *Server) votePoll(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Options []int `json:"options"`
	}
	if err := readJSON(r, &body); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	c, err := clientOf[network.PollClient](s, r.PathValue("id"), "voting in polls of this network isn't possible here")
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	note(r, "options", body.Options)
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	p, err := c.Vote(ctx, r.PathValue("id"), r.PathValue("mid"), body.Options)
	reply(w, p, err, statusUpstream)
}
