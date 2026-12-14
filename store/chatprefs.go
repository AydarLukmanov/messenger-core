package store

import (
	"database/sql"
	"errors"
	"time"
)

// Chat preferences kept beside the chats table: pinned and muted (archived lives in chats.archived).
// They mirror the network's state where the network has it (Telegram, WhatsApp) and are app-only otherwise.

func init() {
	migrations = append(migrations, `CREATE TABLE IF NOT EXISTS chat_prefs (
	chat_id     TEXT PRIMARY KEY,
	pinned      INTEGER NOT NULL DEFAULT 0,
	muted_until INTEGER NOT NULL DEFAULT 0
)`)
}

// MuteForever is the stored mute end of a chat muted with no end.
const MuteForever = -1

// MutedNow tells whether a stored mute end (unix seconds, -1 = forever, 0 = not muted) is in effect.
func MutedNow(until int64) bool { return until == MuteForever || until > time.Now().Unix() }

// SetPinned pins or unpins a chat.
func (s *Store) SetPinned(id string, pinned bool) error {
	_, err := s.db.Exec(`INSERT INTO chat_prefs(chat_id, pinned) VALUES (?, ?)
		ON CONFLICT(chat_id) DO UPDATE SET pinned = excluded.pinned`, id, pinned)
	return err
}

// SetMutedUntil mutes a chat until a unix time (-1 = forever, 0 = unmute).
func (s *Store) SetMutedUntil(id string, until int64) error {
	_, err := s.db.Exec(`INSERT INTO chat_prefs(chat_id, muted_until) VALUES (?, ?)
		ON CONFLICT(chat_id) DO UPDATE SET muted_until = excluded.muted_until`, id, until)
	return err
}

// ChatPrefs returns a chat's pinned flag and mute end.
func (s *Store) ChatPrefs(id string) (pinned bool, mutedUntil int64) {
	_ = s.db.QueryRow(`SELECT pinned, muted_until FROM chat_prefs WHERE chat_id = ?`, id).Scan(&pinned, &mutedUntil)
	return
}

// FillChatPrefs sets Pinned and MutedUntil on chats (expired mutes read as not muted).
func (s *Store) FillChatPrefs(chats []Chat) error {
	rows, err := s.db.Query(`SELECT chat_id, pinned, muted_until FROM chat_prefs WHERE pinned != 0 OR muted_until != 0`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type pref struct {
		pinned bool
		until  int64
	}
	prefs := map[string]pref{}
	for rows.Next() {
		var id string
		var p pref
		if err := rows.Scan(&id, &p.pinned, &p.until); err != nil {
			return err
		}
		prefs[id] = p
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range chats {
		if p, ok := prefs[chats[i].ID]; ok {
			chats[i].Pinned = p.pinned
			if MutedNow(p.until) {
				chats[i].MutedUntil = p.until
			}
		}
	}
	return nil
}

// DeleteChat removes a chat, its messages, reactions and preferences from the app.
func (s *Store) DeleteChat(id string) error {
	for _, q := range []string{
		`DELETE FROM messages WHERE chat_id = ?`,
		`DELETE FROM wa_reactions WHERE chat_id = ?`,
		`DELETE FROM chat_prefs WHERE chat_id = ?`,
		`DELETE FROM chat_projects WHERE chat_id = ?`,
		`DELETE FROM chats WHERE id = ?`,
	} {
		if _, err := s.db.Exec(q, id); err != nil {
			return err
		}
	}
	return nil
}

// LastMessage returns the newest stored message of a chat (ID, sender, time, direction).
func (s *Store) LastMessage(chatID string) (m Message, err error) {
	err = s.db.QueryRow(`SELECT id, from_me, ts, sender_id FROM messages WHERE chat_id = ? ORDER BY ts DESC, rowid DESC LIMIT 1`, chatID).
		Scan(&m.ID, &m.FromMe, &m.TS, &m.SenderID)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	m.ChatID = chatID
	return
}
