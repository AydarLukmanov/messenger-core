package projects

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"messenger/agents"
)

// Task runs: every agent chat that works on a pm task is recorded in projects.db (pm run <id>
// <harness> <session>), so the task remembers who worked on it and the Projects view can reopen
// that chat later. Agents are ephemeral: a task's terminal stops itself once idle (reaper in
// agents/sessions.go) and the chat is resumed from its session id when needed (POST /api/herdr/open).

type pmRun struct {
	ID       int64  `json:"id"`
	Harness  string `json:"harness"` // claude-code, codex, antigravity (agents.NormalizeAgent names)
	Session  string `json:"session,omitempty"`
	Cwd      string `json:"cwd,omitempty"`
	Machine  string `json:"machine,omitempty"`
	Terminal string `json:"terminal,omitempty"`
	Model    string `json:"model,omitempty"`
	LogPath  string `json:"logPath,omitempty"`
	Created  string `json:"created"`
	Updated  string `json:"updated"`
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// populateRunLogs resolves local JSONL transcript log paths for each run (best-effort).
func populateRunLogs(runs []pmRun) []pmRun {
	for i := range runs {
		if runs[i].Machine == "" && runs[i].Session != "" && runs[i].LogPath == "" {
			runs[i].LogPath = agents.TranscriptFile(runs[i].Harness, runs[i].Session)
		}
	}
	return runs
}

// loadRuns: task id → runs, newest first. Empty when the DB predates the runs table.
func loadRuns(db *sql.DB) map[int64][]pmRun {
	out := map[int64][]pmRun{}
	rows, err := db.Query("SELECT task_id, id, harness, session, cwd, machine, terminal, model, created, updated FROM runs ORDER BY updated DESC, id DESC")
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var r pmRun
		if rows.Scan(&id, &r.ID, &r.Harness, &r.Session, &r.Cwd, &r.Machine, &r.Terminal, &r.Model, &r.Created, &r.Updated) == nil {
			out[id] = append(out[id], r)
		}
	}
	return out
}

// recordRun: pm run <task> <harness> [session] --cwd --machine --terminal --model.
func recordRun(ctx context.Context, home string, task int64, r pmRun) error {
	args := []string{"run", strconv.FormatInt(task, 10), r.Harness}
	if r.Session != "" {
		args = append(args, r.Session)
	}
	for _, f := range [][2]string{{"--cwd", r.Cwd}, {"--machine", r.Machine}, {"--terminal", r.Terminal}, {"--model", r.Model}} {
		if f[1] != "" {
			args = append(args, f[0], f[1])
		}
	}
	_, err := pmExec(ctx, home, args...)
	return err
}

// RecordTaskRun records a resumed agent session as a run on a pm task.
// Matches agents.Handler.OnTaskResume.
func RecordTaskRun(ctx context.Context, task int64, sess agents.AgentSession) error {
	return recordRun(ctx, pmHome(), task, pmRun{
		Harness:  sess.Agent,
		Session:  sess.SessionID,
		Cwd:      sess.Cwd,
		Machine:  sess.Machine,
		Terminal: sess.Terminal,
	})
}

// taskAgentLine: the shell line that starts a harness on a task. Claude Code gets its session id
// up front (--session-id); Codex and Antigravity pick their own, resolved later from the terminal.
// Claude Code starts with Messenger's minimal system prompt (agent_system_prompt.md) and tool set.
// When chrome is true, --chrome is passed so Claude Code can use the user's Chrome browser;
// otherwise --no-chrome (Claude Code would auto-enable it); /chrome in the chat still turns it on.
func taskAgentLine(harness, sessionID, home, model, effort, perm, message string, chrome bool, extraDirs ...string) (string, error) {
	var args []string
	switch harness {
	case "claude-code":
		args = []string{"claude", agents.ChromeFlag(chrome), "--system-prompt", agentSystemPrompt, "--tools", agents.ClaudeTools}
		args = append(args, "--session-id", sessionID)
	case "codex":
		args = []string{"codex"}
	case "antigravity":
		args = []string{"agy"}
	default:
		return "", errors.New("unsupported harness")
	}
	seenDir := map[string]bool{}
	for _, d := range append([]string{home}, extraDirs...) { // home "" = a run on another machine: no ~/projects there
		d = strings.TrimSpace(d)
		if d == "" {
			continue
		}
		clean := filepath.Clean(d)
		if seenDir[clean] {
			continue
		}
		seenDir[clean] = true
		args = append(args, "--add-dir", clean)
	}
	if harness == "antigravity" {
		model, effort = normalizeAgyModelEffort(model, effort)
	}
	if effort != "" {
		if h, _ := harnessInfo(shortHarness(harness)); !slices.Contains(h.Efforts, effort) {
			return "", fmt.Errorf("effort %q is not available for %s", effort, h.Name)
		}
		if harness == "codex" {
			args = append(args, "-c", "model_reasoning_effort="+effort)
		} else {
			args = append(args, "--effort", effort)
		}
	}
	pf, err := permissionFlags(harness, perm)
	if err != nil {
		return "", err
	}
	args = append(args, pf...)
	if model != "" {
		args = append(args, "--model", model)
	}
	if harness == "antigravity" {
		args = append(args, "--prompt-interactive", message)
	} else {
		args = append(args, "--", message)
	}
	q := make([]string, len(args))
	for i, a := range args {
		q[i] = shellQuote(a)
	}
	return strings.Join(q, " "), nil
}

// permissionFlags maps Messenger's permission levels to each harness's CLI flags.
// "" keeps the harness's own config (~/.claude/settings.json, ~/.codex/config.toml, …).
//   - plan:  read-only / plan mode (no edits, no commands that change things)
//   - ask:   ask before edits and commands (Claude Code only)
//   - edits: accept file edits, ask for commands (Claude Code, Antigravity)
//   - auto:  automatic review of risky actions (Claude auto mode, Codex --approve-for-me, agy auto)
//   - full:  no prompts, no sandbox
func permissionFlags(harness, perm string) ([]string, error) {
	if perm == "" {
		return nil, nil
	}
	table := map[string]map[string][]string{
		"claude-code": {
			"plan": {"--permission-mode", "plan"}, "ask": {"--permission-mode", "manual"},
			"edits": {"--permission-mode", "acceptEdits"}, "auto": {"--permission-mode", "auto"},
			"full": {"--permission-mode", "bypassPermissions"},
		},
		"codex": {
			"plan": {"--sandbox", "read-only"}, "auto": {"--approve-for-me"},
			"full": {"--dangerously-bypass-approvals-and-sandbox"},
		},
		"antigravity": {
			"plan": {"--mode", "plan"}, "edits": {"--mode", "accept-edits"}, "auto": {"--mode", "auto"},
			"full": {"--dangerously-skip-permissions"},
		},
	}
	f, ok := table[harness][perm]
	if !ok {
		return nil, fmt.Errorf("permission level %q is not available for %s", perm, harness)
	}
	return f, nil
}

//go:embed agent_system_prompt.md
var agentSystemPrompt string

func shellQuote(s string) string {
	if s != "" && strings.Trim(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./=:@~+,") == "" {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

type taskRunReq struct {
	Harness     string `json:"harness"`
	Model       string `json:"model"`
	Effort      string `json:"effort"`
	Permissions string `json:"permissions,omitempty"`
	Chrome      bool   `json:"chrome,omitempty"`
	Message     string `json:"message"`
	Handoff     bool   `json:"handoff,omitempty"`
	HandoffNote string `json:"handoffNote,omitempty"`
	Machine     string `json:"machine,omitempty"` // herdr-core machine to run on; "" = this Mac (remote_runs.go)
}

type taskRunResult struct {
	Address      string          `json:"address"`
	SessionID    string          `json:"sessionId"`
	FirstMessage json.RawMessage `json:"firstMessage,omitempty"`
	Run          pmRun           `json:"-"`
	PriorLogs    []string        `json:"priorLogs,omitempty"`
}

// launchTaskRun starts a fresh, ephemeral agent terminal on a pm task and records the run in projects.db.
func launchTaskRun(ctx context.Context, herdr *agents.Herdr, home string, task *pmTask, req taskRunReq) (taskRunResult, *agents.HerdrErr, int, error) {
	harness := agents.NormalizeAgent(req.Harness)
	model := strings.TrimSpace(req.Model)
	handoffNote := strings.TrimSpace(req.HandoffNote)
	if harness == "" {
		return taskRunResult{}, nil, http.StatusBadRequest, errors.New("unknown harness")
	}
	if model == "" {
		if h, ok := harnessInfo(shortHarness(harness)); ok {
			model = h.defaultModel()
		}
	}
	if harness == "antigravity" {
		model, req.Effort = normalizeAgyModelEffort(model, req.Effort)
	}
	place, err := placeRun(herdr, home, task, req.Machine)
	if err != nil {
		return taskRunResult{}, nil, http.StatusBadGateway, err
	}
	cwd, machine := place.Cwd, place.Machine
	message, priorLogs := taskBrief(task, place, req.Handoff || handoffNote != "", handoffNote, req.Message)
	sessionID := ""
	if harness == "claude-code" {
		sessionID = newUUID()
	}
	var extraDirs []string
	dirsHome := home
	if machine != "" {
		dirsHome = "" // Mac paths (~/projects, screenshots) don't exist there
		req.Chrome = false
	}
	for _, l := range task.Links {
		if machine != "" {
			break
		}
		if filepath.IsAbs(l.Ref) && taskImageTypes[strings.ToLower(filepath.Ext(l.Ref))] != "" {
			dir := filepath.Dir(l.Ref)
			if filepath.Clean(dir) != filepath.Clean(cwd) {
				extraDirs = append(extraDirs, dir)
			}
		}
	}
	line, err := taskAgentLine(harness, sessionID, dirsHome, model, req.Effort, req.Permissions, message, req.Chrome, extraDirs...)
	if err != nil {
		return taskRunResult{}, nil, http.StatusBadRequest, err
	}
	labels := map[string]string{
		"messenger": "1", "project": task.Project, "task": strconv.FormatInt(task.ID, 10),
		"messenger.agent": harness, "messenger.ephemeral": "1",
		"messenger.ttl": strconv.Itoa(int(agents.EphemTTLRecent.Seconds())),
		"where":         task.Project + " #" + strconv.FormatInt(task.ID, 10),
	}
	if sessionID != "" {
		labels["messenger.session"] = sessionID
	}
	if req.Chrome && harness == "claude-code" {
		labels["messenger.chrome"] = "1"
	}
	lr := herdr.Call("terminal.list", nil)
	if lr.Error != nil {
		return taskRunResult{}, lr.Error, 0, nil
	}
	var list struct {
		Terminals []agents.Term `json:"terminals"`
	}
	if err := json.Unmarshal(lr.Result, &list); err != nil {
		return taskRunResult{}, nil, http.StatusBadGateway, err
	}
	agents.PlaceProjectRun(labels, cwd, machine, task.ID, list.Terminals)
	params := map[string]any{
		"line": line, "cwd": cwd, "labels": labels,
		"no_parent": true, "outlive_parent": true, "rm": true,
	}
	if machine != "" {
		params["on"] = machine
		labels["messenger.machine"] = machine
	}
	res := herdr.Call("terminal.run", params)
	if res.Error != nil {
		return taskRunResult{}, res.Error, 0, nil
	}
	var out struct {
		Address      string          `json:"address"`
		FirstMessage json.RawMessage `json:"first_message"`
	}
	_ = json.Unmarshal(res.Result, &out)
	if machine != "" && out.Address != "" && !strings.Contains(out.Address, "/") {
		out.Address = machine + "/" + out.Address
	}
	run := pmRun{Harness: harness, Session: sessionID, Cwd: cwd, Machine: machine, Terminal: out.Address, Model: model}
	if err := recordRun(ctx, home, task.ID, run); err != nil {
		log.Printf("projects: record run of #%d: %v", task.ID, err)
	}
	return taskRunResult{
		Address:      out.Address,
		SessionID:    sessionID,
		FirstMessage: out.FirstMessage,
		Run:          run,
		PriorLogs:    priorLogs,
	}, nil, 0, nil
}

// PostTaskRun handles POST /api/projects/tasks/{id}/run {harness, model, effort, permissions, message (extra instructions), handoff?, handoffNote?, machine?}:
// start a fresh, ephemeral agent terminal on the task (in its repo) and record the run.
func (h *Handler) PostTaskRun(w http.ResponseWriter, r *http.Request) {
	if !agents.HerdrCSRF(w, r) {
		return
	}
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
	var task *pmTask
	for i := range all.Tasks {
		if all.Tasks[i].ID == id {
			task = &all.Tasks[i]
		}
	}
	if task == nil {
		http.Error(w, "no such task", http.StatusNotFound)
		return
	}
	out, herr, status, err := launchTaskRun(r.Context(), h.Herdr, home, task, req)
	if herr != nil {
		writeJSON(w, agents.HerdrResp{Error: herr})
		return
	}
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	h.Herdr.TrackEphemeral(out.Address, agents.EphemTTLRecent)
	if out.SessionID == "" && out.Run.Machine == "" {
		go h.resolveRunSession(home, id, out.Run, 10*time.Minute)
	}
	writeJSON(w, out)
}

var runResolving sync.Map // terminal address → true while a goroutine looks for its session id

// resolveRunSession polls the run's terminal until the harness's session id is known (Codex and
// Antigravity create it once the chat starts), then records it with pm run.
func (h *Handler) resolveRunSession(home string, task int64, run pmRun, budget time.Duration) {
	if run.Terminal == "" {
		return
	}
	if _, busy := runResolving.LoadOrStore(run.Terminal, true); busy {
		return
	}
	defer runResolving.Delete(run.Terminal)
	for deadline := time.Now().Add(budget); time.Now().Before(deadline); time.Sleep(5 * time.Second) {
		sess, ok := h.Herdr.ResolveTerminal(run.Terminal)
		if !ok {
			return // terminal gone
		}
		if sess.SessionID == "" || (sess.Agent != "" && sess.Agent != run.Harness) {
			continue
		}
		run.Session = sess.SessionID
		if err := recordRun(context.Background(), home, task, run); err != nil {
			log.Printf("projects: record session of #%d: %v", task, err)
		}
		return
	}
}

// resolvePendingRuns: runs started here whose session id isn't known yet (e.g. messenger restarted
// while resolving) get another look while their terminal still lives.
func (h *Handler) resolvePendingRuns(home string, all *pmAll) {
	if h.Herdr == nil {
		return
	}
	for _, t := range all.Tasks {
		for _, r := range t.Runs {
			if r.Session == "" && r.Terminal != "" && r.Machine == "" {
				go h.resolveRunSession(home, t.ID, r, time.Minute)
			}
		}
	}
}
