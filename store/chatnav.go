package store

import (
	"database/sql"
	"errors"
	"strings"
	"time"
)

// In-chat navigation data in the store: pinned messages (msg_pins), the page of messages after one
// (scrolling down after a jump), the first message of a day (jump to date) and unread mentions.

func init() {
	migrations = append(migrations, `CREATE TABLE IF NOT EXISTS msg_pins (
	chat_id   TEXT NOT NULL,
	msg_id    TEXT NOT NULL,
	pinned_at INTEGER NOT NULL DEFAULT 0,
	until     INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (chat_id, msg_id)
)`)
}

// PinRef is one pinned message of a chat: when it was pinned and when the pin lapses (WhatsApp; 0 = never).
type PinRef struct {
	MsgID    string
	PinnedAt int64 // unix seconds
	Until    int64 // unix seconds, 0 = no end
}

// AddPin records a pinned message (pinnedAt/until in unix seconds; until 0 = no end).
func (s *Store) AddPin(chatID, msgID string, pinnedAt, until int64) error {
	_, err := s.db.Exec(`INSERT INTO msg_pins(chat_id, msg_id, pinned_at, until) VALUES (?, ?, ?, ?)
		ON CONFLICT(chat_id, msg_id) DO UPDATE SET pinned_at = excluded.pinned_at, until = excluded.until`, chatID, msgID, pinnedAt, until)
	return err
}

// RemovePin forgets a pinned message.
func (s *Store) RemovePin(chatID, msgID string) error {
	_, err := s.db.Exec(`DELETE FROM msg_pins WHERE chat_id = ? AND msg_id = ?`, chatID, msgID)
	return err
}

// ReplacePins sets the complete list of a chat's pinned messages, newest pin first (Telegram's list).
func (s *Store) ReplacePins(chatID string, ids []string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM msg_pins WHERE chat_id = ?`, chatID); err != nil {
		return err
	}
	// the order of the list is kept through pinned_at: newest first gets the largest value
	for i, id := range ids {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO msg_pins(chat_id, msg_id, pinned_at) VALUES (?, ?, ?)`, chatID, id, int64(len(ids)-i)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// Pins returns a chat's pins that have not lapsed, newest pin first.
func (s *Store) Pins(chatID string) ([]PinRef, error) {
	return Collect(s.db, func(sc Scanner) (p PinRef, err error) {
		err = sc.Scan(&p.MsgID, &p.PinnedAt, &p.Until)
		return
	}, `SELECT msg_id, pinned_at, until FROM msg_pins WHERE chat_id = ? AND (until = 0 OR until > ?)
		ORDER BY pinned_at DESC, rowid DESC`, chatID, time.Now().Unix())
}

// MessagesAfter returns up to limit messages of a chat (of one forum topic if topic > 0) newer than message afterID, oldest first.
func (s *Store) MessagesAfter(chatID string, topic int, afterID string, limit int) ([]Message, error) {
	var ts, rid int64
	if err := s.db.QueryRow(`SELECT ts, rowid FROM messages WHERE chat_id = ? AND id = ?`, chatID, afterID).Scan(&ts, &rid); errors.Is(err, sql.ErrNoRows) {
		return []Message{}, nil
	} else if err != nil {
		return nil, err
	}
	return Collect(s.db, func(sc Scanner) (Message, error) { return scanMessage(sc) },
		`SELECT `+messageSelectM+` FROM messages m`+replyJoin+` WHERE m.chat_id = ? AND (? = 0 OR m.topic = ?)
		AND (m.ts > ? OR (m.ts = ? AND m.rowid > ?)) ORDER BY m.ts ASC, m.rowid ASC LIMIT ?`,
		chatID, topic, topic, ts, ts, rid, limit)
}

// MessageAtOrAfter returns the first stored message at or after ts, or else the last one before it.
func (s *Store) MessageAtOrAfter(chatID string, topic int, ts int64) (Message, error) {
	one := func(q string) (Message, error) {
		return scanMessage(s.db.QueryRow(`SELECT `+messageSelectM+` FROM messages m`+replyJoin+` WHERE m.chat_id = ? AND (? = 0 OR m.topic = ?) AND `+q,
			chatID, topic, topic, ts))
	}
	m, err := one(`m.ts >= ? ORDER BY m.ts ASC, m.rowid ASC LIMIT 1`)
	if errors.Is(err, sql.ErrNoRows) {
		m, err = one(`m.ts < ? ORDER BY m.ts DESC, m.rowid DESC LIMIT 1`)
	}
	return m, err
}

// MsgRef points at a message: its ID and time.
type MsgRef struct {
	ID string `json:"id"`
	TS int64  `json:"ts"`
}

// UnreadWindowStart returns the time of the oldest of the newest n incoming messages (the first unread one), 0 if none.
func (s *Store) UnreadWindowStart(chatID string, topic, n int) (int64, error) {
	if n <= 0 {
		return 0, nil
	}
	var ts sql.NullInt64
	err := s.db.QueryRow(`SELECT MIN(ts) FROM (SELECT ts FROM messages WHERE chat_id = ? AND (? = 0 OR topic = ?) AND from_me = 0
		ORDER BY ts DESC, rowid DESC LIMIT ?)`, chatID, topic, topic, n).Scan(&ts)
	return ts.Int64, err
}

// MentionsSince lists incoming messages from ts on that reply to one of ours or contain one of the handles, oldest first.
func (s *Store) MentionsSince(chatID string, topic int, ts int64, handles []string) ([]MsgRef, error) {
	type row struct {
		ref  MsgRef
		text string
		toMe bool
	}
	rows, err := Collect(s.db, func(sc Scanner) (r row, err error) {
		err = sc.Scan(&r.ref.ID, &r.ref.TS, &r.text, &r.toMe)
		return
	}, `SELECT m.id, m.ts, m.text, COALESCE(r.from_me, 0) FROM messages m
		LEFT JOIN messages r ON m.reply_to_id != '' AND r.chat_id = m.chat_id AND r.id = m.reply_to_id
		WHERE m.chat_id = ? AND (? = 0 OR m.topic = ?) AND m.from_me = 0 AND m.ts >= ?
		ORDER BY m.ts ASC, m.rowid ASC LIMIT 1000`, chatID, topic, topic, ts)
	if err != nil {
		return nil, err
	}
	out := []MsgRef{}
	for _, r := range rows {
		if r.toMe || Mentions(r.text, handles) {
			out = append(out, r.ref)
		}
	}
	return out, nil
}

// Mentions reports whether text contains one of the handles (lower case) as a whole word.
func Mentions(text string, handles []string) bool {
	if len(handles) == 0 || !strings.Contains(text, "@") {
		return false
	}
	low := strings.ToLower(text)
	for _, h := range handles {
		for i := 0; h != "" && i < len(low); {
			j := strings.Index(low[i:], h)
			if j < 0 {
				break
			}
			start, end := i+j, i+j+len(h)
			if (start == 0 || !isWordByte(low[start-1])) && (end == len(low) || !isWordByte(low[end])) {
				return true
			}
			i = end
		}
	}
	return false
}

func isWordByte(b byte) bool {
	return b == '_' || b >= '0' && b <= '9' || b >= 'a' && b <= 'z' || b >= 0x80
}
