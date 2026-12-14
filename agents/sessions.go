package agents

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	_ "github.com/mattn/go-sqlite3"
	"messenger/store"
)

// AgentSession identifies an underlying AI agent conversation (Claude Code, Antigravity, Codex)
// running inside a herdr-core terminal, so Activity / Recent Places can jump back to it even
// after the original terminal has closed — auto-launching an ephemeral terminal that stops
// itself once idle.
type AgentSession struct {
	Agent     string `json:"agent"`
	SessionID string `json:"sessionId,omitempty"`
	Cwd       string `json:"cwd,omitempty"`
	Machine   string `json:"machine,omitempty"`
	Where     string `json:"where,omitempty"`
	Title     string `json:"title,omitempty"`
	Terminal  string `json:"terminal,omitempty"`
}

// TermStatus is the agent status block attached to a herdr-core terminal.
type TermStatus struct {
	State string `json:"state"`
	App   string `json:"app"`
	Msg   string `json:"msg"`
}

// TermForeground describes the foreground process of a herdr-core terminal.
type TermForeground struct {
	PID  int      `json:"pid"`
	Name string   `json:"name"`
	Argv []string `json:"argv"`
	Cwd  string   `json:"cwd"`
}

// Term is a terminal descriptor returned by herdr-core's terminal.get / terminal.list.
type Term struct {
	Address    string            `json:"address"`
	Name       string            `json:"name"`
	Title      string            `json:"title"`
	Cwd        string            `json:"cwd"`
	State      string            `json:"state"`
	StatusMS   int64             `json:"status_ms"`
	CreatedMS  int64             `json:"created_ms"`
	Labels     map[string]string `json:"labels"`
	Status     *TermStatus       `json:"status"`
	Foreground *TermForeground   `json:"foreground"`
}

type ephemTerm struct {
	ttl        time.Duration
	lastActive time.Time
}

const (
	EphemRecentWindow = 24 * time.Hour
	EphemTTLRecent    = 30 * time.Minute // recent chat: sticks around for 30m of idle
	EphemTTLOld       = 5 * time.Minute  // older chat: auto-stops after 5m of idle

	// ClaudeTools is the built-in tool set Claude Code agents get (no Agent, AskUserQuestion, plan mode, skills).
	// ToolSearch keeps Web*/Chrome tools deferred (Chrome without it loads all ~20 schemas up front).
	ClaudeTools = "Bash,Read,Edit,Write,WebSearch,WebFetch,ToolSearch"
)

// ChromeFlag returns the Claude Code CLI flag enabling or disabling Chrome integration.
func ChromeFlag(chrome bool) string {
	if chrome {
		return "--chrome"
	}
	return "--no-chrome"
}

var (
	sessionIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{4,128}$`)
)

func ttlForAge(lastTS int64, now time.Time) time.Duration {
	if lastTS > 0 && now.Sub(time.UnixMilli(lastTS)) <= EphemRecentWindow {
		return EphemTTLRecent
	}
	return EphemTTLOld
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// MachineOfAddr returns the machine prefix of a herdr-core terminal address ("machine/id"), or "" for local terminals.
func MachineOfAddr(addr string) string {
	if m, _, ok := strings.Cut(addr, "/"); ok {
		return m
	}
	return ""
}

// NormalizeAgent canonicalizes an agent harness name to "claude-code", "antigravity", or "codex".
func NormalizeAgent(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "claude", "claude-code":
		return "claude-code"
	case "agy", "antigravity":
		return "antigravity"
	case "codex":
		return "codex"
	default:
		return ""
	}
}

// DetectAgent infers the agent harness running in terminal t from its labels, status, or foreground process.
func DetectAgent(t Term) string {
	if a := NormalizeAgent(t.Labels["messenger.agent"]); a != "" {
		return a
	}
	if t.Status != nil {
		if a := NormalizeAgent(t.Status.App); a != "" {
			return a
		}
	}
	if t.Foreground != nil {
		if len(t.Foreground.Argv) > 0 {
			if a := NormalizeAgent(filepath.Base(t.Foreground.Argv[0])); a != "" {
				return a
			}
		}
		if a := NormalizeAgent(t.Foreground.Name); a != "" {
			return a
		}
	}
	return ""
}

// ResolveAgentSession extracts agent metadata and (for local terminals) the active chat/session ID.
func ResolveAgentSession(t Term) AgentSession {
	cwd := t.Cwd
	if t.Foreground != nil && t.Foreground.Cwd != "" {
		cwd = t.Foreground.Cwd
	}
	where := t.Labels["where"]
	if where == "" && cwd != "" {
		where = filepath.Base(cwd)
		if t.Name != "" {
			where += " / " + t.Name
		}
	}
	s := AgentSession{
		Agent:    DetectAgent(t),
		Cwd:      cwd,
		Machine:  MachineOfAddr(t.Address),
		Where:    where,
		Title:    t.Title,
		Terminal: t.Address,
	}
	// The label is the session messenger launched the terminal with; after /clear, /new or a resume inside
	// the terminal the agent runs another one. So what the process itself shows wins (live_session.go);
	// the label is the fallback (remote machines, nothing resolved).
	label := t.Labels["messenger.session"]
	if !sessionIDRe.MatchString(label) {
		label = ""
	}
	known := false
	if s.Machine == "" && t.Foreground != nil && t.Foreground.PID > 0 {
		switch s.Agent {
		case "claude-code":
			s.SessionID = resolveClaudeSession(t.Foreground.PID)
		case "antigravity":
			s.SessionID, known = resolveAgySession(t.Foreground.PID)
		case "codex":
			s.SessionID, known = resolveCodexSession(t, s.Cwd)
		}
	}
	if s.SessionID == "" && !known {
		s.SessionID = label
	}
	return s
}

func resolveClaudeSession(pid int) string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	b, err := os.ReadFile(filepath.Join(home, ".claude", "sessions", strconv.Itoa(pid)+".json"))
	if err != nil {
		return ""
	}
	var rec struct {
		SessionID string `json:"sessionId"`
	}
	if json.Unmarshal(b, &rec) == nil && sessionIDRe.MatchString(rec.SessionID) {
		return rec.SessionID
	}
	return ""
}

// ResumeCommand returns the shell command to resume an agent conversation by session ID.
func ResumeCommand(agent, sessionID string, chrome bool) (string, error) {
	if !sessionIDRe.MatchString(sessionID) {
		return "", fmt.Errorf("invalid session id")
	}
	switch NormalizeAgent(agent) {
	case "claude-code":
		// The system prompt is recorded with the session, so a resume keeps the one it started with.
		return "claude " + ChromeFlag(chrome) + " --tools " + ClaudeTools + " --resume '" + sessionID + "'", nil
	case "antigravity":
		return "agy --conversation '" + sessionID + "'", nil
	case "codex":
		return "codex resume '" + sessionID + "'", nil
	default:
		return "", fmt.Errorf("unsupported agent: %s", agent)
	}
}

// PastSessionPrefix: a chat view can also point at a session with no live terminal (a past run of a pm
// task, Projects): "session:<agent>/<session id>[<cwd, absolute>]" stands for that session's own log.
const PastSessionPrefix = "session:"

// ResolveChatTarget resolves what a chat view reads (?t=): a live terminal's address, or a past session.
func ResolveChatTarget(h *Herdr, t string) (AgentSession, bool) {
	rest, ok := strings.CutPrefix(t, PastSessionPrefix)
	if !ok {
		return h.ResolveTerminal(t)
	}
	agent, rest, ok := strings.Cut(rest, "/")
	if !ok {
		return AgentSession{}, false
	}
	switch agent {
	case "claude-code", "codex", "antigravity":
	default:
		return AgentSession{}, false
	}
	sid, cwd, _ := strings.Cut(rest, "/")
	if !sessionIDRe.MatchString(sid) {
		return AgentSession{}, false
	}
	if cwd != "" {
		cwd = filepath.Clean("/" + cwd)
	}
	return AgentSession{Agent: agent, SessionID: sid, Cwd: cwd}, true
}

// ResolveTerminal fetches a terminal from herdr-core and resolves its agent/session metadata.
func (h *Herdr) ResolveTerminal(addr string) (AgentSession, bool) {
	if h == nil || addr == "" {
		return AgentSession{}, false
	}
	r := h.Call("terminal.get", map[string]any{"terminal": addr})
	if r.Error != nil || len(r.Result) == 0 {
		return AgentSession{}, false
	}
	var t Term
	if json.Unmarshal(r.Result, &t) != nil || t.Address == "" {
		return AgentSession{}, false
	}
	return ResolveAgentSession(t), true
}

// AttachAdd tracks active browser WebSocket attachments to a terminal and resets its ephemeral idle clock.
func (h *Herdr) AttachAdd(addr string, delta int) {
	if h == nil || addr == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.attached == nil {
		h.attached = map[string]int{}
	}
	n := h.attached[addr] + delta
	if n <= 0 {
		delete(h.attached, addr)
	} else {
		h.attached[addr] = n
	}
	if e, ok := h.ephem[addr]; ok {
		e.lastActive = time.Now()
		h.ephem[addr] = e
	}
}

// TrackEphemeral registers a terminal address to be auto-stopped once idle past ttl.
func (h *Herdr) TrackEphemeral(addr string, ttl time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ephem == nil {
		h.ephem = map[string]ephemTerm{}
	}
	h.ephem[addr] = ephemTerm{ttl: ttl, lastActive: time.Now()}
}

// TouchEphemeral resets the idle clock for an ephemeral terminal if tracked.
func (h *Herdr) TouchEphemeral(addr string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if e, ok := h.ephem[addr]; ok {
		e.lastActive = time.Now()
		h.ephem[addr] = e
	}
}

// StartReaper periodically checks ephemeral terminals (spawned by Messenger on auto-resume)
// and stops them once idle past their TTL, while never killing a terminal that has an active
// viewer or an agent currently working/blocked.
func (h *Herdr) StartReaper(ctx context.Context) {
	go func() {
		tk := time.NewTicker(30 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				h.reapEphemeral(time.Now())
			}
		}
	}()
}

func (h *Herdr) reapEphemeral(now time.Time) {
	r := h.Call("terminal.list", nil)
	if r.Error != nil || len(r.Result) == 0 {
		return
	}
	var list struct {
		Terminals []Term `json:"terminals"`
	}
	if json.Unmarshal(r.Result, &list) != nil {
		return
	}
	live := map[string]bool{}
	var toKill []string

	h.mu.Lock()
	if h.ephem == nil {
		h.ephem = map[string]ephemTerm{}
	}
	for _, t := range list.Terminals {
		if t.State != "live" {
			continue
		}
		live[t.Address] = true
		if t.Labels["messenger.ephemeral"] != "1" {
			delete(h.ephem, t.Address) // user pinned it
			continue
		}
		e, ok := h.ephem[t.Address]
		if !ok {
			ttlSec, _ := strconv.Atoi(t.Labels["messenger.ttl"])
			if ttlSec <= 0 {
				ttlSec = int(EphemTTLOld.Seconds())
			}
			last := now
			if t.StatusMS > 0 {
				last = time.UnixMilli(t.StatusMS)
			}
			e = ephemTerm{ttl: time.Duration(ttlSec) * time.Second, lastActive: last}
		}
		if t.StatusMS > 0 {
			if st := time.UnixMilli(t.StatusMS); st.After(e.lastActive) {
				e.lastActive = st
			}
		}
		busy := h.attached[t.Address] > 0 || (t.Status != nil && (t.Status.State == "working" || t.Status.State == "blocked"))
		if busy {
			e.lastActive = now
		}
		h.ephem[t.Address] = e
		if !busy && now.Sub(e.lastActive) >= e.ttl {
			toKill = append(toKill, t.Address)
			delete(h.ephem, t.Address)
		}
	}
	for addr := range h.ephem {
		if !live[addr] {
			delete(h.ephem, addr)
		}
	}
	h.mu.Unlock()

	for _, addr := range toKill {
		res := h.Call("terminal.kill", map[string]any{"terminal": addr})
		if res.Error == nil {
			log.Printf("herdr: auto-stopped idle ephemeral terminal %s", addr)
		}
	}
}

// PlaceProjectRun places a task in an existing Herdr space for this folder, or uses a stable
// space ID so concurrent first launches converge. Each run owns its tab.
func PlaceProjectRun(labels map[string]string, cwd, machine string, task int64, terms []Term) {
	if !filepath.IsAbs(cwd) {
		return
	}
	folder := filepath.Clean(cwd)
	var space, name string
	for _, t := range terms {
		id := t.Labels["herdr.space"]
		if t.State != "live" || MachineOfAddr(t.Address) != machine || id == "" {
			continue
		}
		dir := t.Cwd
		if t.Foreground != nil && t.Foreground.Cwd != "" {
			dir = t.Foreground.Cwd
		}
		if filepath.Clean(dir) != folder || (space != "" && id >= space) {
			continue
		}
		space = id
		name, _, _ = strings.Cut(t.Labels["where"], " / ")
	}
	if space == "" {
		hash := sha256.Sum256([]byte(folder))
		space = fmt.Sprintf("project-%x", hash[:12])
	}
	if name == "" {
		name = filepath.Base(folder)
	}
	labels["herdr.space"] = space
	labels["herdr.tab"] = newUUID()
	labels["where"] = fmt.Sprintf("%s / #%d", name, task)
}

// HerdrOpen handles POST /api/herdr/open {agent, sessionId, cwd, machine, terminal, lastTs, where}.
// Finds an already-live terminal running that agent session, or auto-launches an ephemeral
// terminal resuming it. Returns {address, resumed, existing, ttlSec}.
func (h *Handler) HerdrOpen(w http.ResponseWriter, r *http.Request) {
	if !HerdrCSRF(w, r) {
		return
	}
	var req struct {
		Agent     string `json:"agent"`
		SessionID string `json:"sessionId"`
		Cwd       string `json:"cwd"`
		Machine   string `json:"machine"`
		Terminal  string `json:"terminal"`
		LastTS    int64  `json:"lastTs"`
		Where     string `json:"where"`
		Task      int64  `json:"task"`             // pm task: the resumed terminal is recorded as its run
		Chrome    bool   `json:"chrome,omitempty"` // Claude Code: start with --chrome
	}
	if err := readJSON(r, &req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	agent := NormalizeAgent(req.Agent)
	if agent == "" || !sessionIDRe.MatchString(req.SessionID) {
		http.Error(w, "invalid agent or sessionId", http.StatusBadRequest)
		return
	}
	if h.Store != nil && (req.Cwd == "" || req.LastTS == 0 || req.Where == "") {
		cwd, machine, where, terminal, lastTS := h.Store.LastAgentSession(agent, req.SessionID)
		if req.Cwd == "" {
			req.Cwd = cwd
		}
		if req.Machine == "" {
			req.Machine = machine
		}
		if req.Where == "" {
			req.Where = where
		}
		if req.Terminal == "" {
			req.Terminal = terminal
		}
		if req.LastTS == 0 {
			req.LastTS = lastTS
		}
	}

	// 1. Check if a live terminal is already running this session.
	lr := h.Herdr.Call("terminal.list", nil)
	if lr.Error != nil {
		writeJSON(w, HerdrResp{Error: lr.Error})
		return
	}
	var list struct {
		Terminals []Term `json:"terminals"`
	}
	_ = json.Unmarshal(lr.Result, &list)
	var cands []Term
	for _, t := range list.Terminals {
		if t.State != "live" || MachineOfAddr(t.Address) != req.Machine {
			continue
		}
		if t.Labels["messenger.session"] == req.SessionID && ResolveAgentSession(t).SessionID == req.SessionID {
			h.Herdr.TouchEphemeral(t.Address)
			writeJSON(w, map[string]any{"address": t.Address, "resumed": false, "existing": true})
			return
		}
		if DetectAgent(t) == agent {
			if t.Address == req.Terminal {
				cands = append([]Term{t}, cands...) // check hinted terminal first
			} else {
				cands = append(cands, t)
			}
		}
	}
	for _, t := range cands {
		if resolved := ResolveAgentSession(t); resolved.SessionID == req.SessionID {
			h.Herdr.TouchEphemeral(t.Address)
			writeJSON(w, map[string]any{"address": t.Address, "resumed": false, "existing": true})
			return
		}
	}

	// 2. Not live: auto-launch an ephemeral terminal resuming this session.
	cmd, err := ResumeCommand(agent, req.SessionID, req.Chrome)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	ttl := ttlForAge(req.LastTS, time.Now())
	labels := map[string]string{
		"messenger":           "1",
		"messenger.ephemeral": "1",
		"messenger.agent":     agent,
		"messenger.session":   req.SessionID,
		"messenger.ttl":       strconv.Itoa(int(ttl.Seconds())),
	}
	if req.Chrome && agent == "claude-code" {
		labels["messenger.chrome"] = "1"
	}
	if req.Where != "" {
		labels["where"] = req.Where
	}
	if req.Task > 0 {
		labels["task"] = strconv.FormatInt(req.Task, 10)
		if h.PlaceProjectRun != nil {
			h.PlaceProjectRun(labels, req.Cwd, req.Machine, req.Task, list.Terminals)
		} else {
			PlaceProjectRun(labels, req.Cwd, req.Machine, req.Task, list.Terminals)
		}
	}
	params := map[string]any{
		"line":           cmd,
		"no_parent":      true,
		"outlive_parent": true,
		"rm":             true,
		"labels":         labels,
	}
	if req.Cwd != "" {
		params["cwd"] = req.Cwd
	}
	if req.Machine != "" {
		params["on"] = req.Machine
	}
	runRes := h.Herdr.Call("terminal.run", params)
	if runRes.Error != nil {
		writeJSON(w, HerdrResp{Error: runRes.Error})
		return
	}
	var out struct {
		Address string `json:"address"`
	}
	_ = json.Unmarshal(runRes.Result, &out)
	addr := out.Address
	if req.Machine != "" && addr != "" && !strings.Contains(addr, "/") {
		addr = req.Machine + "/" + addr
	}
	h.Herdr.TrackEphemeral(addr, ttl)
	if req.Task > 0 && h.OnTaskResume != nil {
		sess := AgentSession{Agent: agent, SessionID: req.SessionID, Cwd: req.Cwd, Machine: req.Machine, Where: req.Where, Terminal: addr}
		go func() {
			if err := h.OnTaskResume(context.Background(), req.Task, sess); err != nil {
				log.Printf("projects: record resumed run of #%d: %v", req.Task, err)
			}
		}()
	}

	data := map[string]any{
		"terminal":  addr,
		"path":      "/agents/" + addr,
		"agent":     agent,
		"sessionId": req.SessionID,
		"ttlSec":    int(ttl.Seconds()),
	}
	if req.Cwd != "" {
		data["cwd"] = req.Cwd
	}
	if req.Machine != "" {
		data["machine"] = req.Machine
	}
	if req.Where != "" {
		data["where"] = req.Where
		data["title"] = "Agent " + req.Where
	}
	dev := deviceOf(r)
	if h.DeviceOf != nil {
		dev = h.DeviceOf(r)
	}
	it := &store.Interaction{
		TS: time.Now().UnixMilli(), Origin: "cmd", Kind: "agent.resume",
		Device: dev, Session: r.Header.Get("X-Session"), Status: 200, Data: data,
	}
	if h.AppendInteraction != nil {
		go h.AppendInteraction(it)
	} else if h.Store != nil {
		go func() { _ = h.Store.AppendInteraction(it) }()
	}

	writeJSON(w, map[string]any{"address": addr, "resumed": true, "ttlSec": int(ttl.Seconds())})
}
