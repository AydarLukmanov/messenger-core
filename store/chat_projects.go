package store

import (
	"strings"
	"time"
)

// Chat ↔ project links: which pm projects (~/projects) the user discusses in a chat, how often, and a
// free note ("with Anna: invoices and the Q1 launch"). Set on the Chat projects page; read by the msg CLI
// (msg projects) so an agent going through a day of messages knows which chats belong to which project.

func init() {
	migrations = append(migrations, `CREATE TABLE IF NOT EXISTS chat_projects (
	chat_id TEXT NOT NULL,
	project TEXT NOT NULL,
	often   TEXT NOT NULL DEFAULT '',
	note    TEXT NOT NULL DEFAULT '',
	updated INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (chat_id, project)
)`, `CREATE INDEX IF NOT EXISTS chat_projects_project ON chat_projects(project)`)
}

// ChatProject is one chat ↔ project link.
type ChatProject struct {
	ChatID  string `json:"chatId"`
	Project string `json:"project"`
	Often   string `json:"often,omitempty"` // "main", "often", "sometimes", "rarely" or "" (not said)
	Note    string `json:"note,omitempty"`
	Updated int64  `json:"updated"` // unix ms
}

// ChatProjectOften is the allowed values of ChatProject.Often.
var ChatProjectOften = map[string]bool{"": true, "main": true, "often": true, "sometimes": true, "rarely": true}

// ChatProjects returns every chat ↔ project link, by chat then project.
func (s *Store) ChatProjects() ([]ChatProject, error) {
	rows, err := s.db.Query(`SELECT chat_id, project, often, note, updated FROM chat_projects ORDER BY chat_id, project`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ChatProject{}
	for rows.Next() {
		var p ChatProject
		if err := rows.Scan(&p.ChatID, &p.Project, &p.Often, &p.Note, &p.Updated); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// SetChatProject adds or updates a chat ↔ project link.
func (s *Store) SetChatProject(p ChatProject) error {
	_, err := s.db.Exec(`INSERT INTO chat_projects(chat_id, project, often, note, updated) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(chat_id, project) DO UPDATE SET often = excluded.often, note = excluded.note, updated = excluded.updated`,
		p.ChatID, p.Project, p.Often, strings.TrimSpace(p.Note), time.Now().UnixMilli())
	return err
}

// RemoveChatProject removes a chat ↔ project link.
func (s *Store) RemoveChatProject(chatID, project string) error {
	_, err := s.db.Exec(`DELETE FROM chat_projects WHERE chat_id = ? AND project = ?`, chatID, project)
	return err
}
