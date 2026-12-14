// msg projects: which pm projects the user discusses in which chat (set in Settings → Chat projects,
// stored in app.db chat_projects). An agent going through a day of messages uses it to sort them by project.
package main

import (
	"fmt"
	"sort"
	"strings"
)

type chatProject struct {
	Chat     string `json:"chat"`
	ChatName string `json:"chat_name"`
	Network  string `json:"network"`
	Project  string `json:"project"`
	Often    string `json:"often,omitempty"`
	Note     string `json:"note,omitempty"`
}

// cmdProjects: msg projects [chat] [--project P].
func cmdProjects(o opts) error {
	var only *Chat
	if len(o.pos) > 0 {
		c, err := findChat(strings.Join(o.pos, " "))
		if err != nil {
			return err
		}
		only = c
	}
	proj := strings.ToLower(o.vals["project"])
	rows, err := db.Query(`SELECT chat_id, project, often, note FROM chat_projects ORDER BY project, chat_id`)
	if err != nil {
		if strings.Contains(err.Error(), "no such table") {
			rows = nil
		} else {
			return err
		}
	}
	list := []chatProject{}
	if rows != nil {
		defer rows.Close()
		for rows.Next() {
			var p chatProject
			if err := rows.Scan(&p.Chat, &p.Project, &p.Often, &p.Note); err != nil {
				return err
			}
			if only != nil && p.Chat != only.ID || proj != "" && strings.ToLower(p.Project) != proj {
				continue
			}
			p.ChatName = p.Chat
			if c := chatByID[p.Chat]; c != nil {
				p.ChatName, p.Network = c.Name, c.Network
			}
			list = append(list, p)
		}
		if err := rows.Err(); err != nil {
			return err
		}
	}
	if asJSON {
		return printJSON(list)
	}
	if len(list) == 0 {
		fmt.Println("No chat ↔ project links yet (set them in Messenger → Settings → Chat projects).")
		return nil
	}
	// grouped by project: the question an agent usually has is "which chats are about X"
	sort.SliceStable(list, func(i, j int) bool { return list[i].Project < list[j].Project })
	last := ""
	for _, p := range list {
		if p.Project != last {
			if last != "" {
				fmt.Println()
			}
			fmt.Println(p.Project + ":")
			last = p.Project
		}
		line := fmt.Sprintf("  %s (%s)", oneLine(p.ChatName), p.Chat)
		if p.Often != "" {
			line += " [" + p.Often + "]"
		}
		if p.Note != "" {
			line += ": " + oneLine(p.Note)
		}
		fmt.Println(line)
	}
	return nil
}

func oneLine(s string) string { return strings.Join(strings.Fields(s), " ") }
