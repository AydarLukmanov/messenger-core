// Chat handlers: the chat list, a chat's messages, the cross-chat stream, sending, editing, reactions.
package web

import (
	"context"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"messenger/accounts"
	"messenger/network"
	"messenger/store"
)

// clearUnread resets the local counter and, for networks that support it (Gmail, and Telegram when
// enabled on the account), marks the chat or topic as read on the server.
func (s *Server) clearUnread(id string, topic int) {
	_ = s.Store.SetUnread(id, 0)
	if c, err := clientOf[network.ReadMarker](s, id, ""); err == nil {
		go func() {
			if err := c.MarkRead(id, topic); err != nil {
				log.Printf("%v: mark read %s: %v", c, id, err)
			}
		}()
	}
}

func (s *Server) chats(w http.ResponseWriter, r *http.Request) {
	chats, err := s.Store.Chats(r.URL.Query().Get("account"))
	if err == nil {
		err = s.Store.FillChatPrefs(chats)
	}
	reply(w, chats, err, http.StatusInternalServerError)
}

func (s *Server) chat(w http.ResponseWriter, r *http.Request) {
	c, err := s.Store.Chat(r.PathValue("id"))
	if err == nil {
		one := []store.Chat{c}
		_ = s.Store.FillChatPrefs(one)
		c = one[0]
	}
	reply(w, c, err, http.StatusNotFound)
}

func (s *Server) messages(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	topic, _ := strconv.Atoi(r.URL.Query().Get("topic"))
	if before := r.URL.Query().Get("before"); before != "" {
		s.olderMessages(w, r, id, topic, before)
		return
	}
	if q := strings.TrimSpace(r.URL.Query().Get("q")); q != "" { // search within the chat (stored messages)
		msgs, err := s.Store.SearchMessages(id, topic, q, 100)
		if msgs == nil {
			msgs = []store.Message{}
		}
		reply(w, msgs, err, http.StatusInternalServerError)
		return
	}
	if aroundID := r.URL.Query().Get("aroundId"); aroundID != "" {
		s.messagesAroundID(w, r, id, topic, aroundID)
		return
	}
	if c, err := clientOf[network.HistoryFetcher](s, id, ""); err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		if err := c.FetchHistory(ctx, id, topic); err != nil {
			log.Printf("%v: history %s topic %d: %v", c, id, topic, err)
		}
		cancel()
	}
	var msgs []store.Message
	var err error
	if around, _ := strconv.ParseInt(r.URL.Query().Get("around"), 10, 64); around > 0 {
		msgs, err = s.Store.MessagesAround(id, topic, around, 100)
	} else {
		msgs, err = s.Store.Messages(id, topic, 200)
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.clearUnread(id, topic)
	writeJSON(w, msgs)
}

// messagesAroundID serves ?aroundId=<message id>: loads messages centered on a specific message ID,
// fetching a window from the network if the message (or its surroundings) aren't stored locally yet.
func (s *Server) messagesAroundID(w http.ResponseWriter, r *http.Request, id string, topic int, aroundID string) {
	fetch := func() error {
		c, err := clientOf[network.AroundFetcher](s, id, "")
		if err != nil {
			return nil
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		return c.FetchAround(ctx, id, topic, aroundID)
	}
	fetched := false
	target, err := s.Store.Message(id, aroundID)
	if err != nil {
		fetched = true
		if ferr := fetch(); ferr != nil {
			http.Error(w, ferr.Error(), statusUpstream)
			return
		}
		target, err = s.Store.Message(id, aroundID)
		if err != nil {
			http.Error(w, "original message not found (it may have been deleted)", http.StatusNotFound)
			return
		}
	}
	msgs, err := s.Store.MessagesAround(id, topic, target.TS, 100)
	if err == nil && len(msgs) <= 1 && !fetched {
		if ferr := fetch(); ferr == nil {
			msgs, err = s.Store.MessagesAround(id, topic, target.TS, 100)
		}
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.clearUnread(id, topic)
	writeJSON(w, msgs)
}

// olderMessages serves ?before=<message id>: the page of messages older than it, for loading on scroll.
// When the local store runs out, Telegram and WhatsApp chats load older history from the network first.
// An empty list means the start of the chat.
func (s *Server) olderMessages(w http.ResponseWriter, r *http.Request, id string, topic int, before string) {
	const page = 50
	msgs, err := s.Store.MessagesBefore(id, topic, before, page)
	if err == nil && len(msgs) < page {
		if c, e := clientOf[network.OlderFetcher](s, id, ""); e == nil {
			oldestID := before
			if len(msgs) > 0 {
				oldestID = msgs[0].ID
			}
			ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
			n, ferr := c.FetchOlder(ctx, id, topic, oldestID)
			cancel()
			if ferr != nil {
				log.Printf("%s: older messages of %s: %v", accounts.AccountOf(id), id, ferr)
			}
			if n > 0 {
				msgs, err = s.Store.MessagesBefore(id, topic, before, page)
			}
		}
	}
	reply(w, msgs, err, http.StatusInternalServerError)
}

// streamQuery reads the chat filter shared by stream and timeline: ?dir=in|out&network=&account=&archived=1&unread=1
func streamQuery(r *http.Request) store.StreamQuery {
	q := r.URL.Query()
	return store.StreamQuery{Space: q.Get("space"), Dir: q.Get("dir"), Network: q.Get("network"), Account: q.Get("account"), Archived: q.Get("archived") == "1", Unread: q.Get("unread") == "1"}
}

// stream lists messages of all chats, newest first: ?before=<unix ts>&beforeSeq=<seq>&limit= (or ?after=&afterSeq= for the page just newer) plus the streamQuery filter
func (s *Server) stream(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	sq := streamQuery(r)
	sq.Before, _ = strconv.ParseInt(q.Get("before"), 10, 64)
	sq.BeforeSeq, _ = strconv.ParseInt(q.Get("beforeSeq"), 10, 64)
	sq.After, _ = strconv.ParseInt(q.Get("after"), 10, 64)
	sq.AfterSeq, _ = strconv.ParseInt(q.Get("afterSeq"), 10, 64)
	sq.Limit, _ = strconv.Atoi(q.Get("limit"))
	items, err := s.Store.Stream(sq)
	reply(w, items, err, http.StatusInternalServerError)
}

// timeline returns compact ticks for the stream's timeline strip: ?since=<unix ts> plus the streamQuery filter
func (s *Server) timeline(w http.ResponseWriter, r *http.Request) {
	since, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	ticks, err := s.Store.Timeline(streamQuery(r), since)
	reply(w, ticks, err, http.StatusInternalServerError)
}

func (s *Server) topics(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	c, err := clientOf[network.TopicLister](s, id, "this chat has no topics")
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	topics, err := c.Topics(ctx, id)
	if err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	sort.SliceStable(topics, func(i, j int) bool {
		if topics[i].Pinned != topics[j].Pinned {
			return topics[i].Pinned
		}
		return topics[i].LastTS > topics[j].LastTS
	})
	writeJSON(w, topics)
}

// markRead clears the local unread counter and, where enabled (Gmail, Telegram), marks read on the server.
func (s *Server) markRead(w http.ResponseWriter, r *http.Request) {
	var body struct{ Topic int }
	_ = readJSON(r, &body)
	s.clearUnread(r.PathValue("id"), body.Topic)
	writeJSON(w, okReply)
}

// markUnread flags a chat as unread again (local counter only, like the rest of the unread state).
func (s *Server) markUnread(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	c, err := s.Store.Chat(id)
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	if c.Unread == 0 {
		err = s.Store.SetUnread(id, 1)
	}
	s.Hub.Publish("chats", nil)
	reply(w, okReply, err, http.StatusInternalServerError)
}

func (s *Server) send(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/") {
		s.sendImage(w, r, id)
		return
	}
	var body struct {
		Text    string
		Topic   int
		ReplyTo string
	}
	if err := readJSON(r, &body); err != nil || strings.TrimSpace(body.Text) == "" {
		http.Error(w, "empty message", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	var m store.Message
	c, err := clientOf[network.Client](s, id, "")
	if err == nil {
		m, err = c.Send(ctx, id, body.Text, body.Topic, strings.TrimSpace(body.ReplyTo))
	}
	if err == nil {
		note(r, "msgId", m.ID)
	}
	reply(w, m, err, statusUpstream)
}

// Editing and reactions work where the network implements network.Editor / network.Reactor.
const (
	errNoEdit  = "messages of this network can't be edited here"
	errNoReact = "messages of this network can't be reacted to here"
)

func (s *Server) editMessage(w http.ResponseWriter, r *http.Request) {
	var body struct{ Text string }
	if err := readJSON(r, &body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	chatID, msgID := r.PathValue("id"), r.PathValue("mid")
	c, err := clientOf[network.Editor](s, chatID, errNoEdit)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if err := c.Edit(ctx, chatID, msgID, strings.TrimSpace(body.Text)); err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	m, err := s.Store.Message(chatID, msgID)
	reply(w, m, err, http.StatusNotFound)
}

func (s *Server) react(w http.ResponseWriter, r *http.Request) {
	var body struct{ Emoji string }
	if err := readJSON(r, &body); err != nil || body.Emoji == "" {
		http.Error(w, "no emoji", http.StatusBadRequest)
		return
	}
	chatID, msgID := r.PathValue("id"), r.PathValue("mid")
	c, err := clientOf[network.Reactor](s, chatID, errNoReact)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	note(r, "emoji", body.Emoji)
	rx, err := c.React(ctx, chatID, msgID, body.Emoji)
	reply(w, map[string]any{"reactions": rx}, err, statusUpstream)
}
