package projects

import (
	"fmt"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"

	"messenger/agents"
	"messenger/network"
)

// The first message an agent gets when it starts on a pm task (Projects, Next, quick dictation,
// pm-handoff). It is self-contained and the same for every harness (Claude Code, Codex,
// Antigravity): the task itself, where it stands, and the few pm commands the agent needs, so
// it can start working without first running a skill or fetching the task. Kept short: only
// non-empty fields, no repeats, logs as paths (read on demand), not contents.

// legacyNextMsg: the old opening "/next #<id> <title>" (older UI tabs, scripts) means "no extra instructions".
func legacyNextMsg(id int64, msg string) bool {
	p := "/next #" + strconv.FormatInt(id, 10)
	return msg == p || strings.HasPrefix(msg, p+" ")
}

// recentTaskRuns: up to n runs, newest first, one per chat (a resumed session counts once), with local log paths.
func recentTaskRuns(task *pmTask, n int) []pmRun {
	var out []pmRun
	seen := map[string]bool{}
	for _, r := range task.Runs {
		key := fmt.Sprintf("run:%d", r.ID)
		if r.Session != "" {
			key = r.Harness + "/" + r.Session
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		if r.LogPath == "" && r.Machine == "" && r.Session != "" {
			r.LogPath = agents.TranscriptFile(r.Harness, r.Session)
		}
		out = append(out, r)
		if len(out) >= n {
			break
		}
	}
	return out
}

// taskBrief builds the opening message. handoff adds the previous chats (with log paths) and the
// handoff note; extra is the user's own instructions for this run. It returns the prior log paths too.
// A run on another machine (place.Machine) gets the remote how-to instead of the pm / msg one.
func taskBrief(task *pmTask, place runPlace, handoff bool, note, extra string) (string, []string) {
	cwd, remote := place.Cwd, place.Machine != ""
	id := task.ID
	title := strings.TrimSpace(task.Title)
	body := strings.TrimSpace(task.Body)
	extra = strings.TrimSpace(extra)
	if legacyNextMsg(id, extra) {
		extra = ""
	}
	note = strings.TrimSpace(note)
	var b strings.Builder
	sec := func(name, text string) {
		if text = strings.TrimSpace(text); text != "" {
			fmt.Fprintf(&b, "\n\n## %s\n%s", name, text)
		}
	}
	fmt.Fprintf(&b, "You are working on task #%d of project %q, in %s.\n\n# %s", id, task.Project, cwd, title)
	if body != "" && body != title {
		sec("What the user wants", body)
	}
	sec("Done when", task.DoneWhen)
	if task.Status != "" && task.Status != "todo" {
		sec("Status", task.Status+": "+strings.TrimSpace(task.Result))
	}
	sec("Where the last chat left it", task.Left)
	if len(task.Links) > 0 {
		var imgs, other []string
		for _, k := range task.Links {
			s := "- " + k.Ref
			if k.Note != "" {
				s += " — " + k.Note
			}
			if !remote && filepath.IsAbs(k.Ref) && taskImageTypes[strings.ToLower(filepath.Ext(k.Ref))] != "" {
				imgs = append(imgs, s)
			} else {
				other = append(other, s)
			}
		}
		if len(imgs) > 0 {
			sec("Attached screenshots (read these image files directly)", strings.Join(imgs, "\n"))
		}
		if len(other) > 0 {
			sec("Linked (msg: refs open with `msg show <ref>`)", strings.Join(other, "\n"))
		}
	}
	var logs []string
	if handoff {
		sec("Handoff note", note)
		if runs := recentTaskRuns(task, 5); len(runs) > 0 {
			var l []string
			for _, r := range runs {
				s := "- " + r.Updated + " " + r.Harness
				if r.Model != "" {
					s += " (" + r.Model + ")"
				}
				if r.Machine != "" {
					s += " on " + r.Machine
				}
				if r.LogPath != "" && !remote {
					s += ": " + r.LogPath
					logs = append(logs, r.LogPath)
				} else if r.Session != "" {
					s += " session " + r.Session
				}
				l = append(l, s)
			}
			sec("Previous chats on this task, newest first (JSONL logs; read only the parts you need)", strings.Join(l, "\n"))
		}
	}
	sec("Instructions from the user for this run", extra)
	if remote {
		b.WriteString("\n\n" + remoteHowTo(strconv.FormatInt(id, 10), place.Machine, place.Note))
		return b.String(), logs
	}
	b.WriteString("\n\n" + strings.ReplaceAll("## How to work\n- First read this repo's agent instructions (CLAUDE.md or AGENTS.md) and follow them; open other files only when needed.\n- Act on your own; ask the user only for decisions that are theirs.\n- To show something visually, put a ```html or ```svg block in your reply: Messenger renders it live (sandboxed).\n\n## Tools (shell commands)\n`pm`: the user's projects and tasks (stored in ~/projects/projects.db; change them only with pm, never edit the db or its .md files). This chat is already recorded on task #{ID}.\n- `pm show {ID}`: this task in full · `pm list <project>`: open tasks · `pm search <text>`\n- `pm done {ID} \"<what changed + proof: output, paths, screenshots>\"`: when the task is finished\n- `pm left {ID} \"<done / next / what the next chat must know>\"`: when you stop before the end (blocked, need the user, context too big); short, replaces the old note\n- `pm link {ID} <msg-ref|file|url> \"<note>\"` · `pm add <project> \"<title>\" --body \"...\"`: a new task found on the way · `pm help`\n- `pm start <id> [preset]`: start an agent on a task when the user asks (`pm start --options`: offer the presets; model, effort, permissions only if the user wants them)\n`msg`: the user's "+msgNets()+" messages.\n- `msg show <ref>` · `msg search <words> [--chat <chat>]` · `msg read <chat>` · `msg file <ref> [--text]` · `msg help`\n- `msg send <chat> \"<text>\" --note \"<why>\"` only queues a message; the user approves it. Send only when asked. `msg outgoing` lists the queue; `msg discard <id>` takes one back, `msg edit <id> \"<text>\"` rewrites it.", "{ID}", strconv.FormatInt(id, 10)))
	return b.String(), logs
}

// PostTaskBrief handles POST /api/projects/tasks/{id}/brief {message, handoff?, handoffNote?, machine?} → {text}: what an agent started on the task gets.
func (h *Handler) PostTaskBrief(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		http.Error(w, "bad task id", http.StatusBadRequest)
		return
	}
	var req taskRunReq
	if err := readJSON(r, &req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	home := pmHome()
	all, err := loadProjects(home)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	for i := range all.Tasks {
		if t := &all.Tasks[i]; t.ID == id {
			place, err := placeRun(h.Herdr, home, t, req.Machine)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadGateway)
				return
			}
			text, _ := taskBrief(t, place, req.Handoff || strings.TrimSpace(req.HandoffNote) != "", req.HandoffNote, req.Message)
			writeJSON(w, map[string]string{"text": text})
			return
		}
	}
	http.Error(w, "no such task", http.StatusNotFound)
}

// msgNets names the networks of this build for the task brief ("WhatsApp, Telegram and Gmail").
func msgNets() string {
	var names []string
	for _, d := range network.Drivers() {
		names = append(names, d.Name)
	}
	switch len(names) {
	case 0:
		return "stored"
	case 1:
		return names[0]
	}
	return strings.Join(names[:len(names)-1], ", ") + " and " + names[len(names)-1]
}
