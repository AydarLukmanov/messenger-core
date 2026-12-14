package agents

// Which conversation an Antigravity or Codex process shows right now (Claude Code: resolveClaudeSession in
// sessions.go). Never a guess: known with id "" means it can't be told or is a new, still empty chat, and the
// Chat view then shows the terminal's screen instead of another chat; !known lets the launch label decide.

import (
	"context"
	"database/sql"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var (
	agyPresenceRe = regexp.MustCompile(`/presence/([0-9a-fA-F-]{36})\.lock$`)
	agyConvRe     = regexp.MustCompile(`conversations/([0-9a-fA-F-]{36})\.db$`)
	agyBrainRe    = regexp.MustCompile(`/brain/([0-9a-fA-F-]{36})$`)
)

func resolveAgySession(pid int) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(ctx, "lsof", "-Fn", "-p", strconv.Itoa(pid)).Output()
	if err != nil && len(out) == 0 {
		return "", false
	}
	return agySessionOf(string(out))
}

// agySessionOf reads lsof -Fn output. agy holds presence/<id>.lock of the conversation on screen. The brain dirs
// and dbs of conversations shown before (/clear) stay open too, so without a lock only a single one counts.
func agySessionOf(lsof string) (string, bool) {
	presence, older := map[string]bool{}, map[string]bool{}
	for _, line := range strings.Split(lsof, "\n") {
		if !strings.HasPrefix(line, "n") {
			continue
		}
		if m := agyPresenceRe.FindStringSubmatch(line); m != nil {
			presence[m[1]] = true
		} else if m := agyConvRe.FindStringSubmatch(line); m != nil {
			older[m[1]] = true
		} else if m := agyBrainRe.FindStringSubmatch(line); m != nil {
			older[m[1]] = true
		}
	}
	ids := presence
	if len(ids) == 0 {
		ids = older
	}
	if len(ids) == 1 {
		for id := range ids {
			return id, true
		}
	}
	return "", len(ids) > 1
}

type codexThread struct {
	id, name, first string
	updatedMS       int64
}

// resolveCodexSession: Codex sessions run in a shared daemon, so the process doesn't hold its log open. Its
// terminal title does name the thread ("⠸ <thread> | <project>"; a new empty chat: just "<project>").
func resolveCodexSession(t Term, cwd string) (string, bool) {
	home, err := os.UserHomeDir()
	if err != nil || cwd == "" {
		return "", false
	}
	db, err := sql.Open("sqlite3", "file:"+filepath.Join(home, ".codex", "state_5.sqlite")+"?mode=ro&_busy_timeout=1000")
	if err != nil {
		return "", false
	}
	defer db.Close()
	// guardian reviews and other subagents are threads in the same folder: not the chat on screen
	rows, err := db.Query(`SELECT id, COALESCE(NULLIF(name, ''), title, ''), COALESCE(first_user_message, ''), COALESCE(updated_at_ms, updated_at * 1000)
		FROM threads WHERE cwd = ? AND archived = 0 AND COALESCE(thread_source, 'user') = 'user' AND source NOT LIKE '%subagent%'
		ORDER BY updated_at DESC LIMIT 200`, cwd)
	if err != nil {
		return "", false
	}
	defer rows.Close()
	var ths []codexThread
	for rows.Next() {
		var c codexThread
		if rows.Scan(&c.id, &c.name, &c.first, &c.updatedMS) == nil && sessionIDRe.MatchString(c.id) {
			ths = append(ths, c)
		}
	}
	if rows.Err() != nil {
		return "", false
	}
	var argv []string
	if t.Foreground != nil {
		argv = t.Foreground.Argv
	}
	return matchCodexThread(ths, t.Title, argv, t.StatusMS, t.CreatedMS)
}

func squash(s string) string { return strings.Join(strings.Fields(s), " ") }

func matchCodexThread(ths []codexThread, title string, argv []string, statusMS, createdMS int64) (string, bool) {
	title = squash(strings.TrimLeft(title, "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏ "))
	if title == "" {
		return "", false
	}
	// the thread is one part of the title, or several when its name has " | " itself
	segs := strings.Split(title, " | ")
	parts := map[string]bool{}
	for i := range segs {
		for j := i + 1; j <= len(segs); j++ {
			if len(segs) == 1 || !(i == len(segs)-1) { // the last one alone is the project
				parts[strings.Join(segs[i:j], " | ")] = true
			}
		}
	}
	var hits []codexThread
	for _, c := range ths {
		if c.name != "" && parts[squash(c.name)] {
			hits = append(hits, c)
		}
	}
	if len(hits) == 0 { // not named yet: the title is the start of the first message
		for _, c := range ths {
			first := squash(c.first)
			for p := range parts {
				p = strings.TrimRight(p, "….")
				if len(segs) > 1 && len(p) >= 8 && strings.Contains(first, p) {
					hits = append(hits, c)
					break
				}
			}
		}
	}
	if len(hits) <= 1 {
		if len(hits) == 1 {
			return hits[0].id, true
		}
		return "", true
	}
	// several fit: not one last changed before this terminal existed (unless it was started to resume it). What
	// else the terminal was started with says nothing after /new, so then only the time of the last change counts.
	var alive []codexThread
	for _, c := range hits {
		if c.updatedMS >= createdMS-2000 {
			alive = append(alive, c)
		}
	}
	if len(alive) == 0 {
		for _, c := range hits {
			if slices.Contains(argv, c.id) {
				return c.id, true
			}
		}
	}
	if len(alive) == 1 {
		return alive[0].id, true
	}
	var near []codexThread
	for _, c := range alive {
		if d := c.updatedMS - statusMS; statusMS > 0 && d > -2000 && d < 2000 {
			near = append(near, c)
		}
	}
	if len(near) == 1 {
		return near[0].id, true
	}
	return "", true
}
