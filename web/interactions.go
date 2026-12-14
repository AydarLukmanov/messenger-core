// Interaction log HTTP handlers and command-recording middleware. Storage lives in store/interactions.go.
package web

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"messenger/store"
)

func (s *Server) appendInteraction(it *store.Interaction) {
	if err := s.Store.AppendInteraction(it); err == nil {
		s.Hub.Publish("interaction", it)
	}
}

// deviceOf: "phone|tablet|desktop · local|tailnet|public".
func deviceOf(r *http.Request) string {
	ua := r.UserAgent()
	d := "desktop"
	switch {
	case strings.Contains(ua, "iPad"):
		d = "tablet"
	case strings.Contains(ua, "iPhone") || strings.Contains(ua, "Android") && strings.Contains(ua, "Mobile"):
		d = "phone"
	case strings.Contains(ua, "Android"):
		d = "tablet"
	}
	host := r.Host
	via := "public"
	switch {
	case strings.HasPrefix(host, "127.0.0.1") || strings.HasPrefix(host, "localhost") || strings.HasPrefix(host, "[::1]"):
		via = "local"
	case strings.Contains(host, ".ts.net"):
		via = "tailnet"
	}
	return d + " · " + via
}

// ---------- commands ----------

type noteKey struct{}

// note adds a detail (e.g. the sent message's ID) to the command being recorded.
func note(r *http.Request, k string, v any) {
	if m, ok := r.Context().Value(noteKey{}).(map[string]any); ok {
		m[k] = v
	}
}

var commandKinds = map[string]string{
	"POST /api/chats/{id}/send":                 "message.send",
	"POST /api/outgoing/{oid}/send":             "outgoing.send",
	"POST /api/outgoing/{oid}/edit":             "outgoing.edit",
	"POST /api/outgoing/{oid}/discard":          "outgoing.discard",
	"POST /api/chats/{id}/sticker":              "message.sticker",
	"POST /api/chats/{id}/messages/{mid}/edit":  "message.edit",
	"POST /api/chats/{id}/messages/{mid}/react": "message.react",
	"POST /api/chats/{id}/delete":               "message.delete",
	"POST /api/chats/{id}/forward":              "message.forward",
	"POST /api/chats/{id}/read":                 "chat.read",
	"POST /api/chats/{id}/unread":               "chat.unread",
	"POST /api/accounts":                        "account.add",
	"POST /api/accounts/{acct}/remove":          "account.remove",
}

// Medication entries stay in the medication log. Herdr opens log agent.resume themselves.
var commandSkip = map[string]bool{
	"POST /api/interactions":             true,
	"POST /api/voice/log":                true,
	"POST /api/herdr/call":               true,
	"POST /api/herdr/open":               true,
	"POST /api/meds/doses":               true,
	"POST /api/meds/doses/{dose}/remove": true,
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(c int) { w.status = c; w.ResponseWriter.WriteHeader(c) }
func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	return w.ResponseWriter.Write(b)
}

// recordCommands appends every state-changing request (not GET/HEAD) to the interaction log.
func (s *Server) recordCommands(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}
		notes := map[string]any{}
		r = r.WithContext(context.WithValue(r.Context(), noteKey{}, notes))
		sw := &statusWriter{ResponseWriter: w}
		start := time.Now()
		next.ServeHTTP(sw, r) // the mux sets r.Pattern and the path values on r
		if r.Pattern == "" || commandSkip[r.Pattern] {
			return
		}
		kind := commandKinds[r.Pattern]
		if kind == "" {
			kind = strings.TrimPrefix(strings.TrimPrefix(r.Pattern, "POST "), "/api/")
		}
		it := &store.Interaction{TS: start.UnixMilli(), Origin: "cmd", Kind: kind, Device: deviceOf(r), Session: r.Header.Get("X-Session"),
			MsgID: r.PathValue("mid"), Status: sw.status, MS: time.Since(start).Milliseconds()}
		// {id} is a chat only in the chat routes; elsewhere it is a task, a file, a dictation…
		if id := r.PathValue("id"); strings.Contains(r.Pattern, " /api/chats/{id}") {
			it.ChatID = id
		} else if id != "" {
			notes["ref"] = id
		}
		if v, ok := notes["msgId"].(string); ok && it.MsgID == "" {
			it.MsgID = v
			delete(notes, "msgId")
		}
		if a := r.PathValue("acct"); a != "" {
			notes["account"] = a
		}
		if len(notes) > 0 {
			it.Data = notes
		}
		if it.Status == 0 {
			it.Status = 200
		}
		go s.appendInteraction(it)
	})
}

// agentKinds: the herdr calls that are actions worth remembering (the rest are reads and keystrokes).
var agentKinds = map[string]string{"terminal.run": "agent.run", "terminal.interrupt": "agent.interrupt", "terminal.kill": "agent.kill"}

// recordAgentAction logs starting, interrupting and ending terminals/agents in the Agents view, with the
// task given at start, so "what was I doing" includes agent work. path: where to jump back to.
func (s *Server) recordAgentAction(r *http.Request, method string, params, result json.RawMessage) {
	kind := agentKinds[method]
	if kind == "" {
		return
	}
	var p struct {
		Terminal string   `json:"terminal"`
		On       string   `json:"on"`
		Line     string   `json:"line"`
		Argv     []string `json:"argv"`
		Cwd      string   `json:"cwd"`
	}
	_ = json.Unmarshal(params, &p)
	addr := p.Terminal
	if method == "terminal.run" {
		var res struct {
			Address string `json:"address"`
		}
		_ = json.Unmarshal(result, &res)
		addr = res.Address
		if p.On != "" && addr != "" && !strings.Contains(addr, "/") {
			addr = p.On + "/" + addr
		}
	}
	data := map[string]any{"terminal": addr}
	if addr != "" {
		data["path"] = "/agents/" + addr
	}
	task := p.Line
	if len(p.Argv) > 0 {
		task = strings.Join(p.Argv, " ")
	}
	if len(task) > 300 {
		task = task[:300] + "…"
	}
	if task != "" {
		data["task"] = task
	}
	if p.Cwd != "" {
		data["cwd"] = p.Cwd
	}
	go s.appendInteraction(&store.Interaction{TS: time.Now().UnixMilli(), Origin: "cmd", Kind: kind, Device: deviceOf(r), Session: r.Header.Get("X-Session"), Status: 200, Data: data})
}

// ---------- UI events and the read side ----------

var kindRe = regexp.MustCompile(`^[a-z][a-z0-9_.]{0,63}$`)

// POST /api/interactions {session, events: [{ts, kind, chatId, msgId, topic, ms, data}]}
func (s *Server) postInteractions(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Session string              `json:"session"`
		Events  []store.Interaction `json:"events"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if len(body.Events) > 200 {
		body.Events = body.Events[:200]
	}
	now, dev := time.Now().UnixMilli(), deviceOf(r)
	for i := range body.Events {
		it := &body.Events[i]
		if !kindRe.MatchString(it.Kind) {
			continue
		}
		if it.TS <= 0 || it.TS > now+60_000 {
			it.TS = now
		}
		it.Seq, it.Origin, it.Device, it.Session, it.Status = 0, "ui", dev, body.Session, 0
		it.ChatName, it.Network, it.MsgText, it.MsgMedia = "", "", "", ""
		if it.Kind == "nav.agents" && s.Herdr != nil && it.Data != nil {
			if p, ok := it.Data["path"].(string); ok && strings.HasPrefix(p, "/agents/") && !strings.HasPrefix(p, "/agents/session/") {
				if addr, err := url.PathUnescape(strings.TrimPrefix(p, "/agents/")); err == nil && addr != "" {
					it.Data["terminal"] = addr
					if as, ok := s.Herdr.ResolveTerminal(addr); ok {
						if as.Agent != "" {
							it.Data["agent"] = as.Agent
						}
						if as.SessionID != "" {
							it.Data["sessionId"] = as.SessionID
						}
						if as.Cwd != "" {
							it.Data["cwd"] = as.Cwd
						}
						if as.Machine != "" {
							it.Data["machine"] = as.Machine
						}
						if as.Where != "" {
							it.Data["where"] = as.Where
							it.Data["title"] = "Agent " + as.Where
						}
					}
				}
			}
		}
		s.appendInteraction(it)
	}
	writeJSON(w, okReply)
}

// GET /api/interactions?before=<seq>&from=<unix ms>&to=<unix ms>&limit=&kind=<prefix>&chat=<id>&origin=cmd|ui
func (s *Server) getInteractions(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	iq := store.InteractionQuery{Kind: q.Get("kind"), Chat: q.Get("chat"), Origin: q.Get("origin")}
	iq.Before, _ = strconv.ParseInt(q.Get("before"), 10, 64)
	iq.From, _ = strconv.ParseInt(q.Get("from"), 10, 64)
	iq.To, _ = strconv.ParseInt(q.Get("to"), 10, 64)
	iq.Limit, _ = strconv.Atoi(q.Get("limit"))
	list, err := s.Store.Interactions(iq)
	reply(w, list, err, http.StatusInternalServerError)
}

// GET /api/chats/{id}/lastvisit?before=<unix ms>: {start, end} of the previous visit, or {} if none.
func (s *Server) getLastVisit(w http.ResponseWriter, r *http.Request) {
	before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	if before <= 0 {
		before = time.Now().UnixMilli()
	}
	start, end, err := s.Store.LastVisit(r.PathValue("id"), before)
	if err != nil {
		writeJSON(w, map[string]int64{})
		return
	}
	writeJSON(w, map[string]int64{"start": start, "end": end})
}

// GET /api/places?since=<unix ms>&limit=: recently visited places, most recent first.
func (s *Server) getPlaces(w http.ResponseWriter, r *http.Request) {
	since, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	list, err := s.Store.Places(since, limit)
	reply(w, list, err, http.StatusInternalServerError)
}
