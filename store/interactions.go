package store

import (
	"encoding/json"
	"strings"
)

// Interaction log storage (CQRS write/read models over the interactions table).

func init() {
	migrations = append(migrations,
		`CREATE TABLE IF NOT EXISTS interactions (
			seq     INTEGER PRIMARY KEY AUTOINCREMENT,
			ts      INTEGER NOT NULL,          -- unix milliseconds
			origin  TEXT NOT NULL,             -- cmd | ui
			kind    TEXT NOT NULL,             -- e.g. message.send, chat.open, view.change
			device  TEXT NOT NULL DEFAULT '',  -- phone / tablet / desktop + how it reached us
			session TEXT NOT NULL DEFAULT '',  -- browser tab id (X-Session)
			chat_id TEXT NOT NULL DEFAULT '',
			msg_id  TEXT NOT NULL DEFAULT '',
			topic   INTEGER NOT NULL DEFAULT 0,
			status  INTEGER NOT NULL DEFAULT 0, -- cmd: HTTP status
			ms      INTEGER NOT NULL DEFAULT 0, -- cmd: duration; ui: dwell time when known
			data    TEXT NOT NULL DEFAULT ''    -- JSON details
		)`,
		`CREATE INDEX IF NOT EXISTS interactions_ts ON interactions(ts)`,
		`CREATE INDEX IF NOT EXISTS interactions_chat ON interactions(chat_id, ts)`,
	)
}

type Interaction struct {
	Seq     int64          `json:"seq"`
	TS      int64          `json:"ts"`
	Origin  string         `json:"origin"`
	Kind    string         `json:"kind"`
	Device  string         `json:"device,omitempty"`
	Session string         `json:"session,omitempty"`
	ChatID  string         `json:"chatId,omitempty"`
	MsgID   string         `json:"msgId,omitempty"`
	Topic   int            `json:"topic,omitempty"`
	Status  int            `json:"status,omitempty"`
	MS      int64          `json:"ms,omitempty"`
	Data    map[string]any `json:"data,omitempty"`

	// read model only (joined from chats/messages, not stored)
	ChatName string `json:"chatName,omitempty"`
	Network  string `json:"network,omitempty"`
	MsgText  string `json:"msgText,omitempty"`
	MsgMedia string `json:"msgMedia,omitempty"`
}

func (s *Store) AppendInteraction(it *Interaction) error {
	data := ""
	if len(it.Data) > 0 {
		b, _ := json.Marshal(it.Data)
		data = string(b)
	}
	res, err := s.db.Exec(`INSERT INTO interactions(ts, origin, kind, device, session, chat_id, msg_id, topic, status, ms, data) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
		it.TS, it.Origin, it.Kind, it.Device, it.Session, it.ChatID, it.MsgID, it.Topic, it.Status, it.MS, data)
	if err == nil {
		it.Seq, _ = res.LastInsertId()
	}
	return err
}

// InteractionQuery filters the log: Before = seq (0 = newest); From/To = unix ms (0 = open);
// Kind = prefix ("message." …); Chat = chat ID; Origin = cmd | ui.
type InteractionQuery struct {
	Before, From, To   int64
	Kind, Chat, Origin string
	Limit              int
}

// Interactions lists the log newest first, with the chat's name and a preview of the message it refers to (read model).
func (s *Store) Interactions(q InteractionQuery) ([]Interaction, error) {
	if q.Limit <= 0 || q.Limit > 1000 {
		q.Limit = 200
	}
	if q.Before <= 0 {
		q.Before = 1 << 62
	}
	if q.To <= 0 {
		q.To = 1 << 62
	}
	rows, err := s.db.Query(`SELECT i.seq, i.ts, i.origin, i.kind, i.device, i.session, i.chat_id, i.msg_id, i.topic, i.status, i.ms, i.data,
			COALESCE(c.name, ''), COALESCE(c.network, ''), COALESCE(substr(m.text, 1, 160), ''), COALESCE(m.media, '')
		FROM interactions i
		LEFT JOIN chats c ON c.id = i.chat_id AND i.chat_id != ''
		LEFT JOIN messages m ON m.chat_id = i.chat_id AND m.id = i.msg_id AND i.msg_id != ''
		WHERE i.seq < ? AND i.ts >= ? AND i.ts <= ?
		  AND (? = '' OR substr(i.kind, 1, length(?)) = ?) AND (? = '' OR i.chat_id = ?) AND (? = '' OR i.origin = ?)
		ORDER BY i.seq DESC LIMIT ?`, q.Before, q.From, q.To, q.Kind, q.Kind, q.Kind, q.Chat, q.Chat, q.Origin, q.Origin, q.Limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Interaction{}
	for rows.Next() {
		var it Interaction
		var data string
		if err := rows.Scan(&it.Seq, &it.TS, &it.Origin, &it.Kind, &it.Device, &it.Session, &it.ChatID, &it.MsgID, &it.Topic, &it.Status, &it.MS, &data,
			&it.ChatName, &it.Network, &it.MsgText, &it.MsgMedia); err != nil {
			return nil, err
		}
		if data != "" {
			_ = json.Unmarshal([]byte(data), &it.Data)
		}
		// older entries kept task and file ids as the chat id (chat ids are "account:id")
		if it.ChatID != "" && !strings.Contains(it.ChatID, ":") {
			if it.Data == nil {
				it.Data = map[string]any{}
			}
			it.Data["ref"], it.ChatID = it.ChatID, ""
		}
		out = append(out, it)
	}
	return out, rows.Err()
}

// LastVisit is the user's latest visit to a chat that started before `before` (unix ms): when it started and
// when they left (start + the time spent, from the next navigation in the same tab or the app being hidden).
func (s *Store) LastVisit(chatID string, before int64) (start, end int64, err error) {
	var session, path string
	err = s.db.QueryRow(`SELECT ts, session, COALESCE(json_extract(data, '$.path'), '') FROM interactions
		WHERE chat_id = ? AND origin = 'ui' AND kind LIKE 'nav.%' AND ts < ? ORDER BY ts DESC LIMIT 1`, chatID, before).Scan(&start, &session, &path)
	if err != nil {
		return 0, 0, err
	}
	end = start
	var ms int64
	if s.db.QueryRow(`SELECT COALESCE(CASE WHEN kind = 'app.hide' THEN json_extract(data, '$.ms') ELSE json_extract(data, '$.prevMs') END, 0)
		FROM interactions WHERE session = ? AND ts > ? AND (kind LIKE 'nav.%' OR kind = 'app.hide') AND json_extract(data, CASE WHEN kind = 'app.hide' THEN '$.path' ELSE '$.prev' END) = ?
		ORDER BY ts LIMIT 1`, session, start, path).Scan(&ms) == nil && ms > 0 {
		end = start + ms
	}
	return start, end, nil
}

// Place is somewhere the user went in the app (a URL path: a chat, the Stream, an agent, a Drive folder).
type Place struct {
	Path      string `json:"path"`
	Kind      string `json:"kind"`
	Title     string `json:"title,omitempty"`
	ChatID    string `json:"chatId,omitempty"`
	ChatName  string `json:"chatName,omitempty"`
	Network   string `json:"network,omitempty"`
	Agent     string `json:"agent,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
	Cwd       string `json:"cwd,omitempty"`
	Machine   string `json:"machine,omitempty"`
	Terminal  string `json:"terminal,omitempty"`
	Last      int64  `json:"last"`   // unix ms of the latest visit or action there
	Visits    int    `json:"visits"` // navigations to it
	Actions   int    `json:"actions"`
}

// Places is a read model over the log: the places visited or acted in, most recent first.
// One pass over the log, newest first, grouped here. It used to be SQL with correlated subqueries per place,
// which grew with the square of the log (42 s at 18k entries) and, on the store's single connection, froze the whole app.
func (s *Store) Places(since int64, limit int) ([]Place, error) {
	if limit <= 0 || limit > 200 {
		limit = 40
	}
	rows, err := s.db.Query(`SELECT ts, origin, kind, chat_id, data FROM interactions
		WHERE ts >= ? AND ((origin = 'ui' AND kind LIKE 'nav.%') OR (origin = 'cmd' AND status < 400 AND (chat_id != '' OR data != '')))
		ORDER BY ts DESC`, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byPath := map[string]*Place{}
	order := []*Place{} // rows come newest first, so first seen = most recent
	// the newest non-empty value wins
	keep := func(dst *string, v string) {
		if *dst == "" {
			*dst = v
		}
	}
	for rows.Next() {
		var ts int64
		var origin, kind, chatID, data string
		if err := rows.Scan(&ts, &origin, &kind, &chatID, &data); err != nil {
			return nil, err
		}
		if !strings.Contains(chatID, ":") {
			chatID = "" // a task or file id in older entries, not a chat
		}
		var d struct{ Path, Title, Agent, SessionID, Cwd, Machine, Terminal string }
		if data != "" {
			_ = json.Unmarshal([]byte(data), &d)
		}
		path := d.Path
		switch {
		case d.SessionID != "" && d.Agent != "":
			path = "/agents/session/" + d.Agent + "/" + d.SessionID
		case origin == "cmd" && chatID != "":
			path = "/chat/" + chatID
		}
		if path == "" || path == "/" || strings.HasPrefix(path, "/activity") || (origin == "cmd" && chatID == "" && d.Path == "") {
			continue
		}
		pl := byPath[path]
		if pl == nil {
			pl = &Place{Path: path, Last: ts}
			byPath[path] = pl
			order = append(order, pl)
		}
		if origin == "ui" {
			pl.Visits++
			keep(&pl.Kind, strings.TrimPrefix(kind, "nav."))
			keep(&pl.Title, d.Title)
		} else {
			pl.Actions++
			if strings.HasPrefix(kind, "agent.") {
				if d.Title == "" {
					d.Title = "Agent " + d.Terminal
				}
				keep(&pl.Title, d.Title)
			}
		}
		keep(&pl.ChatID, chatID)
		keep(&pl.Agent, d.Agent)
		keep(&pl.SessionID, d.SessionID)
		keep(&pl.Cwd, d.Cwd)
		keep(&pl.Machine, d.Machine)
		keep(&pl.Terminal, d.Terminal)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close() // frees the only connection for the chat lookups below
	out := make([]Place, 0, min(limit, len(order)))
	for _, pl := range order[:min(limit, len(order))] {
		if pl.Kind == "" { // only acted in, never opened
			switch {
			case strings.HasPrefix(pl.Path, "/agents"):
				pl.Kind = "agents"
			case strings.HasPrefix(pl.Path, "/drive"):
				pl.Kind = "drive"
			default:
				pl.Kind = "chats"
			}
		}
		if pl.ChatID != "" {
			// a chat that is gone just has no name
			_ = s.db.QueryRow(`SELECT name, network FROM chats WHERE id = ?`, pl.ChatID).Scan(&pl.ChatName, &pl.Network)
		}
		out = append(out, *pl)
	}
	return out, nil
}

// LastAgentSession looks up the most recent stored metadata for an agent session ID.
func (s *Store) LastAgentSession(agent, sessionID string) (cwd, machine, where, terminal string, lastTS int64) {
	_ = s.db.QueryRow(`SELECT COALESCE(json_extract(NULLIF(data, ''), '$.cwd'), ''), COALESCE(json_extract(NULLIF(data, ''), '$.machine'), ''),
			COALESCE(json_extract(NULLIF(data, ''), '$.where'), ''), COALESCE(json_extract(NULLIF(data, ''), '$.terminal'), ''), ts
		FROM interactions
		WHERE data != '' AND json_extract(data, '$.sessionId') = ? AND (? = '' OR json_extract(data, '$.agent') = ?)
		ORDER BY ts DESC LIMIT 1`, sessionID, agent, agent).Scan(&cwd, &machine, &where, &terminal, &lastTS)
	return
}
