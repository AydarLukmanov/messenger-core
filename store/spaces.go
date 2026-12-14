// Named, overlapping chat filters. Whole accounts include future chats unless individually excluded.
package store

import (
	"errors"
	"strings"
)

const spacesSchema = `
CREATE TABLE IF NOT EXISTS space_revision (id INTEGER PRIMARY KEY CHECK(id = 1), rev INTEGER NOT NULL);
INSERT OR IGNORE INTO space_revision VALUES (1,0);
CREATE TABLE IF NOT EXISTS chat_spaces (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS space_sources (
 space TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
 PRIMARY KEY(space, source)
);
`

type Space struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Accounts []string `json:"accounts"`
	Chats    []string `json:"chats"`
	Except   []string `json:"except"`
}

// Edit the whole list atomically, including assigning one chat to multiple spaces.
type Spaces struct {
	Revision int64   `json:"revision"`
	Items    []Space `json:"items"`
}

var ErrSpaceConflict = errors.New("spaces changed on another device. Reopen the editor and try again")

func (s *Store) Spaces() (Spaces, error) {
	out := Spaces{Items: []Space{}}
	tx, err := s.db.Begin()
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	if err = tx.QueryRow("SELECT rev FROM space_revision").Scan(&out.Revision); err != nil {
		return out, err
	}
	rows, err := tx.Query(`SELECT s.id,s.name,coalesce(r.kind,''),coalesce(r.source,'')
 FROM chat_spaces s LEFT JOIN space_sources r ON s.id=r.space ORDER BY s.rowid,r.rowid`)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	var x *Space
	for rows.Next() {
		var id, name, kind, src string
		if err = rows.Scan(&id, &name, &kind, &src); err != nil {
			return out, err
		}
		if x == nil || x.ID != id {
			out.Items = append(out.Items, Space{id, name, []string{}, []string{}, []string{}})
			x = &out.Items[len(out.Items)-1]
		}
		switch kind {
		case "account":
			x.Accounts = append(x.Accounts, src)
		case "chat":
			x.Chats = append(x.Chats, src)
		case "except":
			x.Except = append(x.Except, src)
		}
	}
	return out, rows.Err()
}

func (ss Spaces) Validate() error {
	ids, names := map[string]bool{}, map[string]bool{"unsorted": true, "all spaces": true}
	for _, x := range ss.Items {
		name := strings.ToLower(strings.TrimSpace(x.Name))
		if x.ID == "" || x.ID == "unsorted" || ids[x.ID] || name == "" || names[name] || len([]rune(x.Name)) > 60 {
			return errors.New("give each space a unique name of up to 60 characters")
		}
		ids[x.ID], names[name] = true, true
		seen := map[string]bool{}
		for _, a := range x.Accounts {
			if a == "" || strings.Contains(a, ":") || seen[a] {
				return errors.New("invalid account selection")
			}
			seen[a] = true
		}
		for _, list := range [][]string{x.Chats, x.Except} {
			for _, c := range list {
				if !strings.Contains(c, ":") || seen[c] {
					return errors.New("invalid chat selection")
				}
				seen[c] = true
			}
		}
	}
	return nil
}

func (s *Store) SaveSpaces(ss Spaces) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.Exec("UPDATE space_revision SET rev=rev+1 WHERE rev=?", ss.Revision)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return ErrSpaceConflict
	}
	if _, err = tx.Exec("DELETE FROM space_sources; DELETE FROM chat_spaces"); err != nil {
		return err
	}
	add, err := tx.Prepare("INSERT INTO space_sources(space,source,kind) VALUES(?,?,?)")
	if err != nil {
		return err
	}
	defer add.Close()
	for _, x := range ss.Items {
		if _, err = tx.Exec("INSERT INTO chat_spaces(id,name) VALUES(?,?)", x.ID, strings.TrimSpace(x.Name)); err != nil {
			return err
		}
		for kind, sources := range map[string][]string{"account": x.Accounts, "chat": x.Chats, "except": x.Except} {
			for _, src := range sources {
				if _, err = add.Exec(x.ID, src, kind); err != nil {
					return err
				}
			}
		}
	}
	return tx.Commit()
}

// Resolve membership before paging. Unsorted is the complement of the union of all spaces.
// An exception only cancels its own account rule, never a match from another space.
func spaceFilter(id string, args []any) (string, []any) {
	if id == "" {
		return "", args
	}
	op, scope := " IN ", " AND r.space=?"
	if id == "unsorted" {
		op, scope = " NOT IN ", ""
	} else {
		args = append(args, id, id)
	}
	return " AND m.chat_id" + op + `(
 SELECT r.source FROM space_sources r WHERE r.kind='chat'` + scope + `
 UNION ALL
 SELECT ch.id FROM chats ch JOIN space_sources r ON r.source=substr(ch.id,1,instr(ch.id,':')-1)
 WHERE r.kind='account'` + scope + `
 AND NOT EXISTS (SELECT 1 FROM space_sources e WHERE e.space=r.space AND e.source=ch.id AND e.kind='except')
 )`, args
}

// A removed account's ID may be reused by a different login.
func (s *Store) forgetSpaceAccount(account string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.Exec("DELETE FROM space_sources WHERE source=? OR instr(source,? || ':')=1", account, account)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		if _, err = tx.Exec("UPDATE space_revision SET rev=rev+1"); err != nil {
			return err
		}
	}
	return tx.Commit()
}
