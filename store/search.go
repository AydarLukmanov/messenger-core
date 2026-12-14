package store

import (
	"strings"
)

// Cross-chat message search and unread mention counts in the store.

// SearchQuery selects messages of all chats whose text (or file name) contains every word of Q.
type SearchQuery struct {
	Space     string
	Q         string
	Network   string // "" = all networks
	Account   string // "" = all accounts
	Before    int64  // paging: only messages older than (Before, BeforeSeq); 0 = newest
	BeforeSeq int64
	Limit     int
}

// searchTerms splits q into at most 8 words (case is ignored by SQLite LIKE for ASCII only).
func searchTerms(q string) []string {
	f := strings.Fields(q)
	if len(f) > 8 {
		f = f[:8]
	}
	return f
}

// likePattern makes a LIKE pattern matching s anywhere, with % _ and \ taken literally (ESCAPE '\').
func likePattern(s string) string {
	return "%" + strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`).Replace(s) + "%"
}

// SearchAll returns the newest messages of all chats (archived included) matching q, newest first.
func (s *Store) SearchAll(q SearchQuery) ([]StreamItem, error) {
	terms := searchTerms(q.Q)
	if len(terms) == 0 {
		return []StreamItem{}, nil
	}
	if q.Limit <= 0 || q.Limit > 200 {
		q.Limit = 50
	}
	before, beforeSeq := q.Before, q.BeforeSeq
	if before <= 0 {
		before = 1 << 62
	}
	if q.Before <= 0 || beforeSeq <= 0 {
		beforeSeq = 1 << 62
	}
	cond, args := spaceFilter(q.Space, []any{before, before, beforeSeq, q.Network, q.Network, q.Account, q.Account, q.Account})
	for _, t := range terms {
		cond += ` AND (m.text LIKE ? ESCAPE '\' OR m.file_name LIKE ? ESCAPE '\')`
		p := likePattern(t)
		args = append(args, p, p)
	}
	args = append(args, q.Limit)
	return Collect(s.db, func(sc Scanner) (it StreamItem, err error) {
		it.Message, err = scanMessage(sc, &it.Seq, &it.ChatName, &it.Network, &it.IsGroup, &it.IsForum)
		it.Account = AccountOf(it.ChatID)
		return
	}, `
		SELECT `+messageSelectM+`, m.rowid, c.name, c.network, c.is_group, c.is_forum
		FROM messages m JOIN chats c ON c.id = m.chat_id`+replyJoin+`
		WHERE (m.ts < ? OR (m.ts = ? AND m.rowid < ?))
		  AND (? = '' OR c.network = ?) AND (? = '' OR substr(c.id, 1, length(?) + 1) = ? || ':')`+cond+`
		ORDER BY m.ts DESC, m.rowid DESC LIMIT ?`, args...)
}

// UnreadMentions counts, per group chat with unread messages, how many of its newest unread incoming
// messages reply to one of ours or contain one of our handles (handles(account), lower case, e.g. "@alice").
// extra holds counts the network itself reported (Telegram dialogs); the larger one wins.
func (s *Store) UnreadMentions(handles func(account string) []string, extra map[string]int) (map[string]int, error) {
	type uc struct {
		id     string
		unread int
	}
	chats, err := Collect(s.db, func(sc Scanner) (c uc, err error) {
		err = sc.Scan(&c.id, &c.unread)
		return
	}, `SELECT id, unread FROM chats WHERE unread > 0 AND is_group = 1`)
	if err != nil {
		return nil, err
	}
	out := map[string]int{}
	for _, c := range chats {
		n := min(c.unread, 300)
		type row struct {
			text   string
			fromMe bool
			toMe   bool
		}
		rows, err := Collect(s.db, func(sc Scanner) (r row, err error) {
			err = sc.Scan(&r.text, &r.fromMe, &r.toMe)
			return
		}, `SELECT m.text, m.from_me, COALESCE(r.from_me, 0) FROM messages m
			LEFT JOIN messages r ON m.reply_to_id != '' AND r.chat_id = m.chat_id AND r.id = m.reply_to_id
			WHERE m.chat_id = ? ORDER BY m.ts DESC, m.rowid DESC LIMIT ?`, c.id, n)
		if err != nil {
			return nil, err
		}
		hs := handles(AccountOf(c.id))
		count := 0
		for _, r := range rows {
			if r.fromMe {
				continue
			}
			if r.toMe || Mentions(r.text, hs) {
				count++
			}
		}
		if e := extra[c.id]; e > count {
			count = min(e, c.unread)
		}
		if count > 0 {
			out[c.id] = count
		}
	}
	return out, nil
}
