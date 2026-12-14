package store

import (
	"strings"
)

// Message actions in the store: deleting messages, and marking a message deleted by its sender.

// DeletedText replaces the text of a message its sender deleted for everyone (WhatsApp).
const DeletedText = "🚫 This message was deleted"

// DeleteMessages removes messages of a chat (and Gmail attachment rows "<id>#N" that belong to them).
// It returns the IDs that were removed and keeps the chat's preview pointing at its newest remaining message.
func (s *Store) DeleteMessages(chatID string, ids []string) ([]string, error) {
	deleted := []string{}
	var newest int64
	for _, id := range ids {
		if id == "" {
			continue
		}
		rows, err := Collect(s.db, scanIDTS, `SELECT id, ts FROM messages WHERE chat_id = ? AND (id = ? OR substr(id, 1, length(?) + 1) = ? || '#')`, chatID, id, id, id)
		if err != nil {
			return deleted, err
		}
		for _, r := range rows {
			if _, err := s.db.Exec(`DELETE FROM messages WHERE chat_id = ? AND id = ?`, chatID, r.id); err != nil {
				return deleted, err
			}
			_, _ = s.db.Exec(`DELETE FROM wa_reactions WHERE chat_id = ? AND msg_id = ?`, chatID, r.id)
			deleted = append(deleted, r.id)
			newest = max(newest, r.ts)
		}
	}
	if len(deleted) > 0 {
		return deleted, s.fixPreview(chatID, newest)
	}
	return deleted, nil
}

type idTS struct {
	id string
	ts int64
}

func scanIDTS(sc Scanner) (idTS, error) {
	var v idTS
	err := sc.Scan(&v.id, &v.ts)
	return v, err
}

// fixPreview points the chat list preview at the newest stored message again after messages up to
// removedTS were taken out (only needed when one of them was the one shown).
func (s *Store) fixPreview(chatID string, removedTS int64) error {
	var lastTS int64
	if err := s.db.QueryRow(`SELECT last_ts FROM chats WHERE id = ?`, chatID).Scan(&lastTS); err != nil || removedTS < lastTS {
		return nil
	}
	_, err := s.db.Exec(`UPDATE chats SET
			last_text = COALESCE((SELECT text FROM messages WHERE chat_id = ?1 ORDER BY ts DESC, rowid DESC LIMIT 1), ''),
			last_ts   = COALESCE((SELECT MAX(ts) FROM messages WHERE chat_id = ?1), last_ts)
		WHERE id = ?1`, chatID)
	return err
}

// DeleteMessagesByID removes messages by ID alone in the chats of one account (Telegram's
// "messages deleted" update names no chat: IDs are unique per account outside channels). Chats whose
// ID (after the prefix) starts with one of skip are left alone. Returns the removed IDs per chat.
func (s *Store) DeleteMessagesByID(prefix string, ids []string, skip ...string) (map[string][]string, error) {
	out := map[string][]string{}
	for _, id := range ids {
		chats, err := Collect(s.db, ScanOne[string], `SELECT chat_id FROM messages WHERE id = ? AND substr(chat_id, 1, length(?)) = ?`, id, prefix, prefix)
		if err != nil {
			return out, err
		}
		for _, c := range chats {
			rest := strings.TrimPrefix(c, prefix)
			skipped := false
			for _, sk := range skip {
				if strings.HasPrefix(rest, sk) {
					skipped = true
				}
			}
			if !skipped {
				out[c] = append(out[c], id)
			}
		}
	}
	for c, list := range out {
		done, err := s.DeleteMessages(c, list)
		if err != nil {
			return out, err
		}
		out[c] = done
	}
	return out, nil
}

// MarkDeleted keeps a message in place but replaces it by a "deleted" note: its text, media and
// reactions are gone (the sender deleted it for everyone). Returns false when it isn't stored.
func (s *Store) MarkDeleted(chatID, id, text string) (bool, error) {
	var ts int64
	if err := s.db.QueryRow(`SELECT ts FROM messages WHERE chat_id = ? AND id = ?`, chatID, id).Scan(&ts); err != nil {
		return false, nil
	}
	res, err := s.db.Exec(`UPDATE messages SET text = ?, media = '', mime = '', file_name = '', raw = NULL, reactions = '', edited = 0
		WHERE chat_id = ? AND id = ? AND text != ?`, text, chatID, id, text)
	if err != nil {
		return false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return false, nil
	}
	_, _ = s.db.Exec(`DELETE FROM wa_reactions WHERE chat_id = ? AND msg_id = ?`, chatID, id)
	_, err = s.db.Exec(`UPDATE chats SET last_text = ? WHERE id = ? AND last_ts = ?`, text, chatID, ts)
	return true, err
}
