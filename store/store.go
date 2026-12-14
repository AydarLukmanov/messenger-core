package store

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	_ "github.com/mattn/go-sqlite3"
)

// Chat is a conversation from any network. IDs are prefixed with the account ID (see accounts.go):
// "wa:<jid>" for WhatsApp, "gm:<thread id>" for Gmail and "tg:u<id>", "tg:c<id>", "tg:ch<id>" for Telegram;
// further accounts use "wa2:", "tg2:", "gm2:" and so on.
type Chat struct {
	SupportStatus string `json:"supportStatus,omitempty"`
	SupportPlan   string `json:"supportPlan,omitempty"`  // support-desk plugins: "free", "trial:<YYYY-MM-DD>" or the paid source
	SupportAdmin  string `json:"supportAdmin,omitempty"` // support-desk plugins: the customer's page in an admin panel
	ID            string `json:"id"`
	Network       string `json:"network"`
	Account       string `json:"account"`
	Name          string `json:"name"`
	IsGroup       bool   `json:"isGroup"`
	LastText      string `json:"lastText"`
	LastTS        int64  `json:"lastTs"`
	Unread        int    `json:"unread"`
	Archived      bool   `json:"archived,omitempty"`
	IsForum       bool   `json:"isForum,omitempty"` // Telegram group split into topics

	Pinned     bool  `json:"pinned,omitempty"`     // chat_prefs (store_chatprefs.go)
	MutedUntil int64 `json:"mutedUntil,omitempty"` // unix seconds, -1 = forever; only set while muted
}

// Topic is a Telegram forum topic. ID 1 is the "General" topic.
type Topic struct {
	ID       int    `json:"id"`
	Title    string `json:"title"`
	Unread   int    `json:"unread"`
	LastTS   int64  `json:"lastTs"`
	LastText string `json:"lastText"`
	Pinned   bool   `json:"pinned,omitempty"`
	Closed   bool   `json:"closed,omitempty"`
}

// Message delivery status (only meaningful for our own messages).
const (
	StatusUnknown   = 0
	StatusSent      = 1
	StatusDelivered = 2
	StatusRead      = 3
)

type Reaction struct {
	Emoji string `json:"emoji"`
	Count int    `json:"count"`
	Mine  bool   `json:"mine,omitempty"`
}

type Message struct {
	ChatID        string     `json:"chatId"`
	ID            string     `json:"id"`
	Sender        string     `json:"sender"`
	FromMe        bool       `json:"fromMe"`
	Text          string     `json:"text"`
	TS            int64      `json:"ts"` // unix seconds
	Status        int        `json:"status,omitempty"`
	Media         string     `json:"media,omitempty"` // photo, video, audio, voice, sticker, document
	Mime          string     `json:"mime,omitempty"`
	FileName      string     `json:"fileName,omitempty"`
	Reactions     []Reaction `json:"reactions,omitempty"`
	Forward       string     `json:"forward,omitempty"`       // original author/channel of a forwarded message
	ForwardChatID string     `json:"forwardChatId,omitempty"` // chat ID of the original message (when known, e.g. Telegram channel posts / Saved Messages)
	ForwardMsgID  string     `json:"forwardMsgId,omitempty"`  // message ID in ForwardChatID
	ReplyToID     string     `json:"replyToId,omitempty"`     // ID of the message being replied to (in the same chat)
	ReplySender   string     `json:"replySender,omitempty"`   // sender of the replied-to message
	ReplyText     string     `json:"replyText,omitempty"`     // preview text of the replied-to message
	Topic         int        `json:"topic,omitempty"`         // forum topic id (Telegram forums only)
	Edited        bool       `json:"edited,omitempty"`        // text was changed after sending

	// SenderID is the network ID of the sender in group chats (WhatsApp: the JID, needed to react).
	SenderID string `json:"-"`

	// Raw is the serialized WhatsApp message, kept for media messages so the file can be downloaded later.
	Raw []byte `json:"-"`
}

type Store struct{ db *sql.DB }

// DB returns the underlying SQLite handle for feature-specific tables outside this package.
func (s *Store) DB() *sql.DB { return s.db }

// RegisterMigration appends SQL statements to run when Open initializes the database.
func RegisterMigration(stmts ...string) { migrations = append(migrations, stmts...) }

// AccountOf returns the account ID of a chat ID ("tg2:u123" -> "tg2").
func AccountOf(chatID string) string {
	acct, _, _ := strings.Cut(chatID, ":")
	return acct
}

const schema = `
CREATE TABLE IF NOT EXISTS chats (
	id        TEXT PRIMARY KEY,
	network   TEXT NOT NULL,
	name      TEXT NOT NULL DEFAULT '',
	is_group  INTEGER NOT NULL DEFAULT 0,
	peer      TEXT NOT NULL DEFAULT '',
	last_text TEXT NOT NULL DEFAULT '',
	last_ts   INTEGER NOT NULL DEFAULT 0,
	unread    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
	chat_id TEXT NOT NULL,
	id      TEXT NOT NULL,
	sender  TEXT NOT NULL DEFAULT '',
	from_me INTEGER NOT NULL DEFAULT 0,
	text    TEXT NOT NULL,
	ts      INTEGER NOT NULL,
	PRIMARY KEY (chat_id, id)
);
CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_id, ts);
-- per-person WhatsApp and Zalo reactions; aggregated into messages.reactions
CREATE TABLE IF NOT EXISTS wa_reactions (
	chat_id TEXT NOT NULL,
	msg_id  TEXT NOT NULL,
	sender  TEXT NOT NULL,
	emoji   TEXT NOT NULL,
	PRIMARY KEY (chat_id, msg_id, sender)
);
CREATE TABLE IF NOT EXISTS sessions (
	token_hash TEXT PRIMARY KEY,
	expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS medication_doses (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	medication TEXT NOT NULL COLLATE NOCASE,
	amount TEXT NOT NULL,
	taken_at INTEGER NOT NULL,
	UNIQUE (medication, amount, taken_at)
);
CREATE INDEX IF NOT EXISTS medication_doses_taken_at ON medication_doses(taken_at DESC, id DESC);
`

// columns added after the first version
var migrations = []string{
	`ALTER TABLE messages ADD COLUMN status INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE messages ADD COLUMN media TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN mime TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN file_name TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN raw BLOB`,
	`ALTER TABLE messages ADD COLUMN reactions TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE chats ADD COLUMN read_outbox INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE messages ADD COLUMN forward TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE chats ADD COLUMN support_status TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE chats ADD COLUMN support_plan TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE chats ADD COLUMN support_admin TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE chats ADD COLUMN is_forum INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE messages ADD COLUMN topic INTEGER NOT NULL DEFAULT 0`,
	`CREATE INDEX IF NOT EXISTS messages_chat_topic_ts ON messages(chat_id, topic, ts)`,
	`CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts)`,
	`ALTER TABLE messages ADD COLUMN edited INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE messages ADD COLUMN forward_chat_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN forward_msg_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN sender_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN reply_to_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN reply_sender TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN reply_text TEXT NOT NULL DEFAULT ''`,
}

func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite3", "file:"+path+"?_journal_mode=WAL&_busy_timeout=5000")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema + spacesSchema); err != nil {
		return nil, fmt.Errorf("migrate: %w", err)
	}
	for _, m := range migrations {
		if _, err := db.Exec(m); err != nil && !strings.Contains(err.Error(), "duplicate column") {
			return nil, fmt.Errorf("migrate: %w", err)
		}
	}
	// messages stored before ticks existed: we know they were at least sent
	if _, err := db.Exec(`UPDATE messages SET status = 1 WHERE from_me = 1 AND status = 0`); err != nil {
		return nil, fmt.Errorf("migrate: %w", err)
	}
	return &Store{db: db}, nil
}

// UpsertChat creates a chat or updates its name/peer. Empty values never overwrite existing ones.
func (s *Store) UpsertChat(c Chat, peer string) error {
	_, err := s.db.Exec(`
		INSERT INTO chats(id, network, name, is_group, peer) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name     = CASE WHEN excluded.name != '' THEN excluded.name ELSE chats.name END,
			is_group = MAX(chats.is_group, excluded.is_group),
			peer     = CASE WHEN excluded.peer != '' THEN excluded.peer ELSE chats.peer END`,
		c.ID, c.Network, c.Name, c.IsGroup, peer)
	return err
}

func (s *Store) UpdateName(id, name string) error {
	_, err := s.db.Exec(`UPDATE chats SET name = ? WHERE id = ? AND name != ?`, name, id, name)
	return err
}

func encodeReactions(r []Reaction) string {
	if len(r) == 0 {
		return ""
	}
	b, _ := json.Marshal(r)
	return string(b)
}

// AddMessage stores a message and bumps the chat preview. Returns false if it already existed
// (in that case media info, status and reactions of the stored copy are still refreshed).
func (s *Store) AddMessage(m Message, network string, countUnread bool) (bool, error) {
	if _, err := s.db.Exec(`INSERT OR IGNORE INTO chats(id, network) VALUES (?, ?)`, m.ChatID, network); err != nil {
		return false, err
	}
	res, err := s.db.Exec(`INSERT OR IGNORE INTO messages(chat_id, id, sender, from_me, text, ts, status, media, mime, file_name, raw, reactions, forward, forward_chat_id, forward_msg_id, reply_to_id, reply_sender, reply_text, topic, edited, sender_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		m.ChatID, m.ID, m.Sender, m.FromMe, m.Text, m.TS, m.Status, m.Media, m.Mime, m.FileName, m.Raw, encodeReactions(m.Reactions), m.Forward, m.ForwardChatID, m.ForwardMsgID, m.ReplyToID, m.ReplySender, m.ReplyText, m.Topic, m.Edited, m.SenderID)
	if err != nil {
		return false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return false, s.refresh(m)
	}
	// reactions may have arrived before the message itself (WhatsApp, Zalo)
	if r, err := s.reactionTotals(m.ChatID, m.ID); err == nil && len(r) > 0 {
		_ = s.SetReactions(m.ChatID, m.ID, r)
	}
	if _, err := s.db.Exec(`UPDATE chats SET last_text = ?, last_ts = ? WHERE id = ? AND last_ts <= ?`,
		m.Text, m.TS, m.ChatID, m.TS); err != nil {
		return true, err
	}
	if countUnread && !m.FromMe {
		_, err = s.db.Exec(`UPDATE chats SET unread = unread + 1 WHERE id = ?`, m.ChatID)
	}
	if m.FromMe {
		_, err = s.db.Exec(`UPDATE chats SET unread = 0 WHERE id = ?`, m.ChatID)
	}
	return true, err
}

// refresh fills in details on an already stored message (e.g. rows saved before media support existed).
func (s *Store) refresh(m Message) error {
	_, err := s.db.Exec(`UPDATE messages SET
			sender          = CASE WHEN COALESCE(sender, '') = '' THEN ? ELSE sender END,
			status          = MAX(status, ?),
			media           = CASE WHEN ? != '' THEN ? ELSE media END,
			mime            = CASE WHEN ? != '' THEN ? ELSE mime END,
			file_name       = CASE WHEN ? != '' THEN ? ELSE file_name END,
			forward         = CASE WHEN ? != '' THEN ? ELSE forward END,
			forward_chat_id = CASE WHEN ? != '' THEN ? ELSE forward_chat_id END,
			forward_msg_id  = CASE WHEN ? != '' THEN ? ELSE forward_msg_id END,
			reply_to_id     = CASE WHEN ? != '' THEN ? ELSE reply_to_id END,
			reply_sender    = CASE WHEN ? != '' THEN ? ELSE reply_sender END,
			reply_text      = CASE WHEN ? != '' THEN ? ELSE reply_text END,
			topic           = CASE WHEN ? != 0 THEN ? ELSE topic END,
			raw             = COALESCE(?, raw),
			text            = CASE WHEN ? THEN ? ELSE text END,
			edited          = MAX(edited, ?),
			sender_id       = CASE WHEN ? != '' THEN ? ELSE sender_id END
		WHERE chat_id = ? AND id = ?`,
		m.Sender, m.Status, m.Media, m.Media, m.Mime, m.Mime, m.FileName, m.FileName, m.Forward, m.Forward, m.ForwardChatID, m.ForwardChatID, m.ForwardMsgID, m.ForwardMsgID, m.ReplyToID, m.ReplyToID, m.ReplySender, m.ReplySender, m.ReplyText, m.ReplyText, m.Topic, m.Topic, m.Raw, m.Edited, m.Text, m.Edited, m.SenderID, m.SenderID, m.ChatID, m.ID)
	if err == nil && m.Reactions != nil {
		err = s.SetReactions(m.ChatID, m.ID, m.Reactions)
	}
	return err
}

// SetStatus raises the delivery status of our own messages (it never goes down).
// Returns the IDs that changed.
func (s *Store) SetStatus(chatID string, ids []string, status int) ([]string, error) {
	changed := []string{}
	for _, id := range ids {
		res, err := s.db.Exec(`UPDATE messages SET status = ? WHERE chat_id = ? AND id = ? AND from_me = 1 AND status < ?`,
			status, chatID, id, status)
		if err != nil {
			return changed, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			changed = append(changed, id)
		}
	}
	return changed, nil
}

// SetStatusUpTo raises the status of our own messages up to and including msgID
// (a Zalo "seen"/"delivered" names only the newest message). Returns the IDs that changed.
func (s *Store) SetStatusUpTo(chatID, msgID string, status int) ([]string, error) {
	var ts int64
	if err := s.db.QueryRow(`SELECT ts FROM messages WHERE chat_id = ? AND id = ?`, chatID, msgID).Scan(&ts); err != nil {
		return nil, nil // not stored here
	}
	ids, err := Collect(s.db, ScanOne[string], `SELECT id FROM messages WHERE chat_id = ? AND from_me = 1 AND status < ? AND ts <= ?`, chatID, status, ts)
	if err != nil {
		return nil, err
	}
	return s.SetStatus(chatID, ids, status)
}

// SetReadOutbox records that the other side read our Telegram messages up to maxID.
func (s *Store) SetReadOutbox(chatID string, maxID int) error {
	if _, err := s.db.Exec(`UPDATE chats SET read_outbox = MAX(read_outbox, ?) WHERE id = ?`, maxID, chatID); err != nil {
		return err
	}
	_, err := s.db.Exec(`UPDATE messages SET status = ? WHERE chat_id = ? AND from_me = 1 AND status < ? AND CAST(id AS INTEGER) <= ?`,
		StatusRead, chatID, StatusRead, maxID)
	return err
}

func (s *Store) ReadOutbox(chatID string) int {
	var n int
	_ = s.db.QueryRow(`SELECT read_outbox FROM chats WHERE id = ?`, chatID).Scan(&n)
	return n
}

// EditMessage replaces a message's text after an edit. Returns false if nothing changed.
func (s *Store) EditMessage(chatID, msgID, text string, edited bool) (bool, error) {
	var ts int64
	if err := s.db.QueryRow(`SELECT ts FROM messages WHERE chat_id = ? AND id = ?`, chatID, msgID).Scan(&ts); err != nil {
		return false, nil // not stored here: nothing to update
	}
	res, err := s.db.Exec(`UPDATE messages SET text = ?, edited = ? WHERE chat_id = ? AND id = ? AND (text != ? OR edited != ?)`,
		text, edited, chatID, msgID, text, edited)
	if err != nil {
		return false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return false, nil
	}
	// keep the chat preview in sync if this is the latest message
	_, err = s.db.Exec(`UPDATE chats SET last_text = ? WHERE id = ? AND last_ts = ?`, text, chatID, ts)
	return true, err
}

func (s *Store) SetReactions(chatID, msgID string, r []Reaction) error {
	_, err := s.db.Exec(`UPDATE messages SET reactions = ? WHERE chat_id = ? AND id = ?`, encodeReactions(r), chatID, msgID)
	return err
}

// SetReaction stores one person's WhatsApp or Zalo reaction (empty emoji removes it; sender "me" is
// our own), updates the message's totals and returns them.
func (s *Store) SetReaction(chatID, msgID, sender, emoji string) ([]Reaction, error) {
	var err error
	if emoji == "" {
		_, err = s.db.Exec(`DELETE FROM wa_reactions WHERE chat_id = ? AND msg_id = ? AND sender = ?`, chatID, msgID, sender)
	} else {
		_, err = s.db.Exec(`INSERT INTO wa_reactions(chat_id, msg_id, sender, emoji) VALUES (?, ?, ?, ?)
			ON CONFLICT(chat_id, msg_id, sender) DO UPDATE SET emoji = excluded.emoji`, chatID, msgID, sender, emoji)
	}
	if err != nil {
		return nil, err
	}
	r, err := s.reactionTotals(chatID, msgID)
	if err != nil {
		return nil, err
	}
	return r, s.SetReactions(chatID, msgID, r)
}

// ReactionOf is one person's current reaction to a message ("" = none).
func (s *Store) ReactionOf(chatID, msgID, sender string) string {
	var e string
	_ = s.db.QueryRow(`SELECT emoji FROM wa_reactions WHERE chat_id = ? AND msg_id = ? AND sender = ?`, chatID, msgID, sender).Scan(&e)
	return e
}

// reactionTotals counts the per-person reactions to a message, most used first.
func (s *Store) reactionTotals(chatID, msgID string) ([]Reaction, error) {
	return Collect(s.db, func(sc Scanner) (r Reaction, err error) {
		err = sc.Scan(&r.Emoji, &r.Count, &r.Mine)
		return
	}, `SELECT emoji, COUNT(*), MAX(sender = 'me') FROM wa_reactions
		WHERE chat_id = ? AND msg_id = ? GROUP BY emoji ORDER BY COUNT(*) DESC, MIN(rowid)`, chatID, msgID)
}

func (s *Store) SetArchived(id string, archived bool) error {
	_, err := s.db.Exec(`UPDATE chats SET archived = ? WHERE id = ?`, archived, id)
	return err
}

func (s *Store) SetForum(id string, forum bool) error {
	_, err := s.db.Exec(`UPDATE chats SET is_forum = ? WHERE id = ?`, forum, id)
	return err
}

func (s *Store) SetUnread(id string, n int) error {
	_, err := s.db.Exec(`UPDATE chats SET unread = ? WHERE id = ?`, n, id)
	return err
}

// MaxMessageID returns the highest numeric message ID stored for a chat (or one forum topic if topic > 0).
func (s *Store) MaxMessageID(chatID string, topic int) int {
	var n int
	_ = s.db.QueryRow(`SELECT COALESCE(MAX(CAST(id AS INTEGER)), 0) FROM messages WHERE chat_id = ? AND (? = 0 OR topic = ?)`,
		chatID, topic, topic).Scan(&n)
	return n
}

func (s *Store) ChatPeer(id string) string {
	var peer string
	_ = s.db.QueryRow(`SELECT peer FROM chats WHERE id = ?`, id).Scan(&peer)
	return peer
}

const chatCols = `id, network, name, is_group, last_text, last_ts, unread, archived, is_forum, support_status, support_plan, support_admin`

func scanChat(sc Scanner) (Chat, error) {
	var c Chat
	err := sc.Scan(&c.ID, &c.Network, &c.Name, &c.IsGroup, &c.LastText, &c.LastTS, &c.Unread, &c.Archived, &c.IsForum, &c.SupportStatus, &c.SupportPlan, &c.SupportAdmin)
	c.Account = AccountOf(c.ID)
	return c, err
}

func (s *Store) Chat(id string) (Chat, error) {
	return scanChat(s.db.QueryRow(`SELECT `+chatCols+` FROM chats WHERE id = ?`, id))
}

// Chats lists chats that have at least one message, newest first, optionally of one account only.
func (s *Store) Chats(account string) ([]Chat, error) {
	prefix := account + ":"
	return Collect(s.db, scanChat, `
		SELECT `+chatCols+` FROM chats
		WHERE last_ts > 0 AND (? = '' OR substr(id, 1, length(?)) = ?)
		ORDER BY last_ts DESC`, account, prefix, prefix)
}

// DeleteAccount removes all chats and messages of an account.
func (s *Store) DeleteAccount(account string) error {
	if err := s.forgetSpaceAccount(account); err != nil {
		return err
	}
	prefix := account + ":"
	for _, q := range []string{
		`DELETE FROM messages WHERE substr(chat_id, 1, length(?)) = ?`,
		`DELETE FROM wa_reactions WHERE substr(chat_id, 1, length(?)) = ?`,
		`DELETE FROM chats WHERE substr(id, 1, length(?)) = ?`,
	} {
		if _, err := s.db.Exec(q, prefix, prefix); err != nil {
			return err
		}
	}
	return nil
}

// Scanner is a *sql.Row or *sql.Rows.
type Scanner interface{ Scan(dest ...any) error }

// Collect runs a query and scans each row with scan. The result is never nil.
func Collect[T any](db *sql.DB, scan func(Scanner) (T, error), query string, args ...any) ([]T, error) {
	rows, err := db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// ScanOne scans a row of a single column.
func ScanOne[T any](sc Scanner) (v T, err error) {
	err = sc.Scan(&v)
	return
}

const messageCols = `chat_id, id, sender, from_me, text, ts, status, media, mime, file_name, reactions, forward, forward_chat_id, forward_msg_id, reply_to_id, reply_sender, reply_text, topic, edited`

// messageSelect returns the SELECT list for message alias m, resolving missing reply_sender / reply_text
// from the replied-to row r (joined on m.chat_id = r.chat_id AND m.reply_to_id = r.id).
const messageSelectM = `m.chat_id, m.id, m.sender, m.from_me, m.text, m.ts, m.status, m.media, m.mime, m.file_name, m.reactions, m.forward, m.forward_chat_id, m.forward_msg_id, m.reply_to_id,
	CASE WHEN m.reply_sender != '' THEN m.reply_sender WHEN r.id IS NOT NULL THEN CASE WHEN r.from_me THEN 'You' ELSE r.sender END ELSE '' END,
	CASE WHEN m.reply_text != '' THEN m.reply_text ELSE substr(COALESCE(r.text, ''), 1, 240) END,
	m.topic, m.edited`

const replyJoin = ` LEFT JOIN messages r ON m.reply_to_id != '' AND r.chat_id = m.chat_id AND r.id = m.reply_to_id`

// scanMessage scans messageCols, followed by any extra columns the query selects after them.
func scanMessage(sc Scanner, extra ...any) (Message, error) {
	var m Message
	var reactions string
	err := sc.Scan(append([]any{&m.ChatID, &m.ID, &m.Sender, &m.FromMe, &m.Text, &m.TS, &m.Status, &m.Media, &m.Mime, &m.FileName, &reactions, &m.Forward, &m.ForwardChatID, &m.ForwardMsgID, &m.ReplyToID, &m.ReplySender, &m.ReplyText, &m.Topic, &m.Edited}, extra...)...)
	if err == nil && reactions != "" {
		_ = json.Unmarshal([]byte(reactions), &m.Reactions)
	}
	return m, err
}

// Message returns one stored message, including its raw payload.
func (s *Store) Message(chatID, id string) (Message, error) {
	var raw []byte
	var senderID string
	m, err := scanMessage(s.db.QueryRow(`SELECT `+messageSelectM+`, m.raw, m.sender_id FROM messages m`+replyJoin+` WHERE m.chat_id = ? AND m.id = ?`, chatID, id), &raw, &senderID)
	m.Raw, m.SenderID = raw, senderID
	return m, err
}

// Raws returns the raw payloads stored for a chat's messages (Gmail keeps UIDs/headers there).
func (s *Store) Raws(chatID string) ([][]byte, error) {
	return Collect(s.db, ScanOne[[]byte], `SELECT raw FROM messages WHERE chat_id = ? AND raw IS NOT NULL`, chatID)
}

// RecentMediaRaws returns the raw data of the newest messages with the given media kind
// in the chats whose ID starts with prefix (one account).
func (s *Store) RecentMediaRaws(prefix, media string, limit int) ([][]byte, error) {
	return Collect(s.db, ScanOne[[]byte], `SELECT raw FROM messages WHERE chat_id >= ? AND chat_id < ? AND media = ? AND raw IS NOT NULL ORDER BY ts DESC LIMIT ?`,
		prefix, prefix+"\uffff", media, limit)
}

// LastRaw returns the newest non-media message of a chat, including its raw payload.
func (s *Store) LastRaw(chatID string) (Message, error) {
	var id string
	err := s.db.QueryRow(`SELECT id FROM messages WHERE chat_id = ? AND media = '' AND raw IS NOT NULL ORDER BY ts DESC, rowid DESC LIMIT 1`, chatID).Scan(&id)
	if err != nil {
		return Message{}, err
	}
	return s.Message(chatID, id)
}

// newest returns the newest limit messages of a chat (of one forum topic if topic > 0) that match the
// extra condition cond (empty, or " AND ..." with its args), oldest first.
func (s *Store) newest(chatID string, topic, limit int, cond string, args ...any) ([]Message, error) {
	args = append(append([]any{chatID, topic, topic}, args...), limit)
	return Collect(s.db, func(sc Scanner) (Message, error) { return scanMessage(sc) }, `
		SELECT `+messageSelectM+` FROM (
			SELECT rowid AS row_ord, * FROM messages WHERE chat_id = ? AND (? = 0 OR topic = ?)`+cond+`
			ORDER BY ts DESC, row_ord DESC LIMIT ?
		) m`+replyJoin+` ORDER BY m.ts ASC, m.row_ord ASC`, args...)
}

// Messages returns the latest `limit` messages of a chat (of one forum topic if topic > 0), oldest first.
func (s *Store) Messages(chatID string, topic, limit int) ([]Message, error) {
	return s.newest(chatID, topic, limit, "")
}

// SearchMessages returns the newest limit messages of a chat (of one forum topic if topic > 0) whose text
// contains q (SQLite LIKE: case-insensitive for ASCII), oldest first.
func (s *Store) SearchMessages(chatID string, topic int, q string, limit int) ([]Message, error) {
	pat := "%" + strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`).Replace(q) + "%"
	return s.newest(chatID, topic, limit, ` AND text LIKE ? ESCAPE '\'`, pat)
}

// MessagesBefore returns up to limit messages of a chat (of one forum topic if topic > 0) older than message beforeID, oldest first.
func (s *Store) MessagesBefore(chatID string, topic int, beforeID string, limit int) ([]Message, error) {
	var ts, rid int64
	if err := s.db.QueryRow(`SELECT ts, rowid FROM messages WHERE chat_id = ? AND id = ?`, chatID, beforeID).Scan(&ts, &rid); err == sql.ErrNoRows {
		return []Message{}, nil // anchor gone (deleted or re-keyed): nothing older to page from
	} else if err != nil {
		return nil, err
	}
	return s.newest(chatID, topic, limit, ` AND (ts < ? OR (ts = ? AND rowid < ?))`, ts, ts, rid)
}

// MessagesAround returns up to limit messages before and limit after ts (inclusive), oldest first.
// Used to jump from the stream to a message that is older than the latest page.
func (s *Store) MessagesAround(chatID string, topic int, ts int64, limit int) ([]Message, error) {
	older, err := s.newest(chatID, topic, limit, ` AND ts <= ?`, ts)
	if err != nil {
		return nil, err
	}
	newer, err := Collect(s.db, func(sc Scanner) (Message, error) { return scanMessage(sc) },
		`SELECT `+messageSelectM+` FROM messages m`+replyJoin+` WHERE m.chat_id = ? AND (? = 0 OR m.topic = ?) AND m.ts > ?
		ORDER BY m.ts ASC, m.rowid ASC LIMIT ?`, chatID, topic, topic, ts, limit)
	if err != nil {
		return nil, err
	}
	return append(older, newer...), nil
}

// StreamItem is one message in the cross-chat stream, with enough about its chat to show it on one line.
type StreamItem struct {
	Message
	Seq      int64  `json:"seq"` // rowid, tie-breaker for paging
	ChatName string `json:"chatName"`
	Network  string `json:"network"`
	Account  string `json:"account"`
	IsGroup  bool   `json:"isGroup"`
	IsForum  bool   `json:"isForum,omitempty"`
}

// StreamQuery selects messages of all chats for the stream view.
type StreamQuery struct {
	Space     string
	Before    int64 // only messages older than (Before, BeforeSeq); 0 = newest
	BeforeSeq int64
	After     int64 // if &gt; 0: only messages newer than (After, AfterSeq), the oldest Limit of them (still returned newest first)
	AfterSeq  int64
	Dir       string // "in", "out" or "" for both
	Network   string // "" = all networks
	Account   string // "" = all accounts
	Archived  bool   // true: only archived chats, false: only non-archived
	Unread    bool   // true: only chats with unread messages (archived or not); overrides Archived
	Limit     int
}

// filter is the SQL condition on messages m and their chats c for the direction/network/account/folder part of q.
func (q StreamQuery) filter() (string, []any) {
	fromMe, hasDir := map[string]int{"in": 0, "out": 1}[q.Dir]
	scope, args := spaceFilter(q.Space, []any{hasDir, fromMe, q.Network, q.Network, q.Account, q.Account, q.Account, q.Unread, q.Unread, q.Archived})
	return `(? = 0 OR m.from_me = ?)
		  AND (? = '' OR c.network = ?) AND (? = '' OR substr(c.id, 1, length(?) + 1) = ? || ':')
		  AND ((? AND c.unread > 0) OR (NOT ? AND c.archived = ?))` + scope, args
}

// Stream returns messages of all chats, newest first.
func (s *Store) Stream(q StreamQuery) ([]StreamItem, error) {
	if q.Limit <= 0 || q.Limit > 500 {
		q.Limit = 200
	}
	before, beforeSeq := q.Before, q.BeforeSeq
	if before <= 0 {
		before = 1 << 62
	}
	if q.Before <= 0 || beforeSeq <= 0 {
		beforeSeq = 1 << 62
	}
	cond, condArgs := q.filter()
	scan := func(sc Scanner) (it StreamItem, err error) {
		it.Message, err = scanMessage(sc, &it.Seq, &it.ChatName, &it.Network, &it.IsGroup, &it.IsForum)
		it.Account = AccountOf(it.ChatID)
		return
	}
	if q.After > 0 {
		afterSeq := q.AfterSeq
		if afterSeq <= 0 {
			afterSeq = 1 << 62 // no seq: strictly after the second
		}
		items, err := Collect(s.db, scan, `
		SELECT `+messageSelectM+`, m.rowid, c.name, c.network, c.is_group, c.is_forum
		FROM messages m JOIN chats c ON c.id = m.chat_id`+replyJoin+`
		WHERE (m.ts > ? OR (m.ts = ? AND m.rowid > ?)) AND `+cond+`
		ORDER BY m.ts, m.rowid LIMIT ?`,
			append(append([]any{q.After, q.After, afterSeq}, condArgs...), q.Limit)...)
		slices.Reverse(items)
		return items, err
	}
	return Collect(s.db, scan, `
		SELECT `+messageSelectM+`, m.rowid, c.name, c.network, c.is_group, c.is_forum
		FROM messages m JOIN chats c ON c.id = m.chat_id`+replyJoin+`
		WHERE (m.ts < ? OR (m.ts = ? AND m.rowid < ?)) AND `+cond+`
		ORDER BY m.ts DESC, m.rowid DESC LIMIT ?`,
		append(append([]any{before, before, beforeSeq}, condArgs...), q.Limit)...)
}

func prefixed(p, cols string) string {
	parts := strings.Split(cols, ", ")
	for i := range parts {
		parts[i] = p + parts[i]
	}
	return strings.Join(parts, ", ")
}

// Tick is one message on the stream's timeline strip.
type Tick struct {
	T   int64  `json:"t"`
	Out bool   `json:"o,omitempty"`
	Net string `json:"n"`
}

// Timeline returns the time, direction and network of every message since `since` matching q's filters.
func (s *Store) Timeline(q StreamQuery, since int64) ([]Tick, error) {
	cond, condArgs := q.filter()
	return Collect(s.db, func(sc Scanner) (t Tick, err error) {
		err = sc.Scan(&t.T, &t.Out, &t.Net)
		return
	}, `
		SELECT m.ts, m.from_me, c.network FROM messages m JOIN chats c ON c.id = m.chat_id
		WHERE m.ts >= ? AND `+cond+`
		ORDER BY m.ts`, append([]any{since}, condArgs...)...)
}

// ChatStats counts a chat's stored messages, by media kind, and finds the oldest one.
func (s *Store) ChatStats(chatID string) (media map[string]int, total int, first int64) {
	media = map[string]int{}
	rows, err := s.db.Query(`SELECT media, COUNT(*), MIN(ts) FROM messages WHERE chat_id = ? GROUP BY media`, chatID)
	if err != nil {
		return media, 0, 0
	}
	defer rows.Close()
	for rows.Next() {
		var kind string
		var n int
		var ts int64
		if rows.Scan(&kind, &n, &ts) != nil {
			continue
		}
		total += n
		if kind != "" {
			media[kind] = n
		}
		if ts > 0 && (first == 0 || ts < first) {
			first = ts
		}
	}
	return media, total, first
}

// ChatOfMessage finds the chat of an account holding message msgID.
func (s *Store) ChatOfMessage(account, msgID string) string {
	var id string
	prefix := account + ":"
	_ = s.db.QueryRow(`SELECT chat_id FROM messages WHERE id = ? AND substr(chat_id, 1, length(?)) = ? LIMIT 1`,
		msgID, prefix, prefix).Scan(&id)
	return id
}

func (s *Store) CreateSession(tokenHash string, expiresAt int64) error {
	_, err := s.db.Exec(`INSERT OR REPLACE INTO sessions(token_hash, expires_at) VALUES (?, ?)`, tokenHash, expiresAt)
	return err
}

func (s *Store) HasSession(tokenHash string, now int64) bool {
	var exp int64
	err := s.db.QueryRow(`SELECT expires_at FROM sessions WHERE token_hash = ?`, tokenHash).Scan(&exp)
	return err == nil && exp > now
}

func (s *Store) DeleteSession(tokenHash string) error {
	_, err := s.db.Exec(`DELETE FROM sessions WHERE token_hash = ?`, tokenHash)
	return err
}

func (s *Store) PruneSessions(now int64) error {
	_, err := s.db.Exec(`DELETE FROM sessions WHERE expires_at <= ?`, now)
	return err
}
