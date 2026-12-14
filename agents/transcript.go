package agents

// Agents → Chat view: the conversation of the agent running in a herdr-core terminal, read from the
// agent's own session log instead of the terminal screen, so the UI can show it as formatted messages.
// Claude Code: ~/.claude/projects/<folder>/<session>.jsonl; Codex: ~/.codex/sessions/Y/M/D/rollout-…-<session>.jsonl;
// Antigravity (agy): ~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl
// (one JSON line per trajectory step, appended when the step is done; the conversations/<id>.db next to it is
// SQLite with protobuf blobs, so the JSONL is what we read).
// The session is found by ResolveAgentSession (sessions.go): local terminals only for now; other
// terminals (shells, added machines) get source "none" and the UI shows the screen text instead.
//
// Logs can be 100+ MB (Claude Code keeps every screenshot as base64), so the first answer reads the log
// backwards from its end only until it has transcriptFirst items, older history comes page by page
// (?before=<offset>), and new lines come incrementally (?off=<offset>).

import (
	"bytes"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

// TranscriptItem is one entry of the conversation as the Chat view shows it.
type TranscriptItem struct {
	Role   string          `json:"role"` // user | assistant | thinking | tool | result | system | approval
	Text   string          `json:"text"`
	Name   string          `json:"name,omitempty"`   // tool name
	Detail string          `json:"detail,omitempty"` // tool input, more of it (an edit as a -/+ diff)
	Ref    string          `json:"ref,omitempty"`    // tool call id (tool and its result share it)
	Path   string          `json:"path,omitempty"`   // tool: absolute path of the file it wrote, edited, read or published
	Err    bool            `json:"err,omitempty"`
	TS     string          `json:"ts,omitempty"`
	Review *ApprovalReview `json:"review,omitempty"`

	dispatched int // Claude REPL result "(dispatched #N)": N; dropped by linkREPL
	replEval   int // output of REPL script #N that came in a later Poll result: linkREPL moves it to that call
}

type ApprovalReview struct {
	RiskLevel         string `json:"risk_level"`
	UserAuthorization string `json:"user_authorization"`
	Outcome           string `json:"outcome"`
	Rationale         string `json:"rationale"`
}

const (
	transcriptFirst   = 300      // first answer, and each page of older history: about this many items…
	transcriptScanMax = 32 << 20 // …reading at most this many bytes backwards (more only to find one item)
	transcriptChunk   = 1 << 20  // backwards read size
	transcriptMaxOut  = 6000     // a tool result is cut to this many characters
)

var transcriptPaths sync.Map // agent+session -> file path

// TranscriptFile locates the local JSONL transcript file for the given agent and session ID.
func TranscriptFile(agent, session string) string {
	if !sessionIDRe.MatchString(session) {
		return ""
	}
	key := agent + "/" + session
	if p, ok := transcriptPaths.Load(key); ok {
		if _, err := os.Stat(p.(string)); err == nil {
			return p.(string)
		}
	}
	home, _ := os.UserHomeDir()
	var pattern string
	switch agent {
	case "claude-code":
		pattern = filepath.Join(home, ".claude", "projects", "*", session+".jsonl")
	case "codex":
		pattern = filepath.Join(home, ".codex", "sessions", "*", "*", "*", "rollout-*"+session+".jsonl")
	case "antigravity":
		logs := filepath.Join(home, ".gemini", "antigravity*", "brain", session, ".system_generated", "logs")
		if m, _ := filepath.Glob(filepath.Join(logs, "transcript_full.jsonl")); len(m) > 0 {
			transcriptPaths.Store(key, m[0])
			return m[0]
		}
		pattern = filepath.Join(logs, "transcript.jsonl") // older/lighter variant: tool args JSON-encoded as strings
	default:
		return ""
	}
	m, _ := filepath.Glob(pattern)
	if len(m) == 0 {
		return ""
	}
	transcriptPaths.Store(key, m[0])
	return m[0]
}

// TranscriptPage is one answer: Items in log order; Next: the offset to continue forward from (after the
// last complete line); Prev: where older history ends (0: nothing older; -1: not computed, incremental read).
type TranscriptPage struct {
	Items []TranscriptItem
	Next  int64
	Prev  int64
}

// ReadTranscript: off > 0 reads the complete lines after byte offset off (incremental); off <= 0 the end of
// the log (about the last transcriptFirst items). cut: older lines were left out.
func ReadTranscript(path, agent string, off int64) (items []TranscriptItem, next int64, cut bool, err error) {
	p, err := ReadTranscriptPage(path, agent, "", off, 0)
	return p.Items, p.Next, p.Prev > 0, err
}

// ReadTranscriptPage: before > 0 → the items of the lines that end at or before byte offset before (older
// history); else off > 0 → the lines after off; else the end of the log. cwd resolves relative tool paths.
func ReadTranscriptPage(path, agent, cwd string, off, before int64) (TranscriptPage, error) {
	f, err := os.Open(path)
	if err != nil {
		return TranscriptPage{}, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return TranscriptPage{}, err
	}
	size := st.Size()
	tp := &transcriptParser{agent: agent, cwd: cwd}
	if agent == "codex" {
		meta := readCodexSessionMeta(f)
		if meta.Cwd != "" {
			tp.cwd = meta.Cwd
		}
		tp.guardianReview = meta.ThreadSource == "guardian_review"
	}
	var pg TranscriptPage
	switch {
	case before > 0:
		pg = readBackward(f, min(before, size), false, tp)
	case off > 0 && off <= size:
		pg = readForward(f, off, tp)
		pg.Prev = -1
	default: // first load, or a log that got shorter (rewritten): its end
		pg = readBackward(f, size, true, tp)
	}
	pg.Items = linkREPL(path, pg.Items, before <= 0)
	return pg, nil
}

type codexSessionMeta struct {
	Cwd          string `json:"cwd"`
	ThreadSource string `json:"thread_source"`
}

// Read the header separately so its metadata is available on every page.
func readCodexSessionMeta(f *os.File) codexSessionMeta {
	buf := make([]byte, 256<<10)
	n, _ := f.ReadAt(buf, 0)
	line, _, _ := bytes.Cut(buf[:n], []byte{'\n'})
	var e struct {
		Type    string           `json:"type"`
		Payload codexSessionMeta `json:"payload"`
	}
	if json.Unmarshal(line, &e) != nil || e.Type != "session_meta" {
		return codexSessionMeta{}
	}
	return e.Payload
}

// readForward parses the complete lines from off on; an unfinished last line is left for the next read.
func readForward(f *os.File, off int64, tp *transcriptParser) TranscriptPage {
	pg := TranscriptPage{Next: off}
	r := io.NewSectionReader(f, off, 1<<62)
	var buf []byte
	chunk := make([]byte, 1<<16)
	for {
		n, err := r.Read(chunk)
		buf = append(buf, chunk[:n]...)
		for {
			i := bytes.IndexByte(buf, '\n')
			if i < 0 {
				break
			}
			pg.Items = append(pg.Items, tp.line(buf[:i+1])...)
			pg.Next += int64(i + 1)
			buf = buf[i+1:]
		}
		if err != nil {
			break
		}
	}
	return pg
}

// readBackward parses lines from end backwards until it has transcriptFirst items (or has read
// transcriptScanMax bytes and found at least one). atEOF: end is the file size, so a last line without its
// newline is still being written and is left for the next incremental read.
func readBackward(f *os.File, end int64, atEOF bool, tp *transcriptParser) TranscriptPage {
	pg := TranscriptPage{Next: end, Prev: end}
	var groups [][]TranscriptItem // per line, newest first
	count := 0
	pos := end
	var carry []byte // the earliest line seen so far, which may begin before pos
	trimTail := atEOF
	for pos > 0 && count < transcriptFirst && (count == 0 || end-pos < transcriptScanMax) {
		n := min(int64(transcriptChunk), pos)
		pos -= n
		buf := make([]byte, int(n)+len(carry))
		if _, err := f.ReadAt(buf[:n], pos); err != nil && err != io.EOF {
			break
		}
		copy(buf[n:], carry)
		carry = nil
		if trimTail {
			i := bytes.LastIndexByte(buf, '\n')
			if i < 0 {
				carry = buf
				pg.Next, pg.Prev = pos, pos
				continue
			}
			buf = buf[:i+1]
			pg.Next, pg.Prev = pos+int64(i+1), pos+int64(i+1)
			trimTail = false
		}
		for len(buf) > 0 && count < transcriptFirst {
			s := bytes.LastIndexByte(buf[:len(buf)-1], '\n') + 1
			if s == 0 && pos > 0 { // the line may begin in the previous chunk
				carry = buf
				break
			}
			if items := tp.line(buf[s:]); len(items) > 0 {
				groups = append(groups, items)
				count += len(items)
			}
			pg.Prev = pos + int64(s)
			buf = buf[:s]
		}
	}
	for i := len(groups) - 1; i >= 0; i-- {
		pg.Items = append(pg.Items, groups[i]...)
	}
	return pg
}

// transcriptParser turns one log line into items; cwd (the session's directory) resolves relative paths.
type transcriptParser struct {
	agent          string
	cwd            string
	guardianReview bool
}

func (tp *transcriptParser) line(l []byte) []TranscriptItem {
	l = bytes.TrimSpace(l)
	if len(l) == 0 {
		return nil
	}
	if len(l) > 64<<10 {
		l = shrinkJSON(l)
	}
	switch tp.agent {
	case "claude-code":
		return tp.claudeItems(l)
	case "codex":
		return tp.codexItems(l)
	case "antigravity":
		return tp.agyItems(l)
	}
	return nil
}

// shrinkJSON empties long base64 strings and data: URLs (screenshots, PDFs) in a big JSON line before it is parsed:
// finding them with IndexByte is much faster than letting encoding/json scan megabytes we would drop anyway.
func shrinkJSON(line []byte) []byte {
	var out []byte
	last, i := 0, 0
	for {
		j := bytes.IndexByte(line[i:], '"')
		if j < 0 {
			break
		}
		start := i + j
		k := start + 1
		for {
			m := bytes.IndexByte(line[k:], '"')
			if m < 0 {
				return line // malformed: leave it to the JSON parser
			}
			k += m
			b := 0
			for p := k - 1; p > start && line[p] == '\\'; p-- {
				b++
			}
			if b%2 == 0 {
				break
			}
			k++
		}
		if k-start-1 > 8192 && bigBinary(line[start+1:start+65]) {
			if out == nil {
				out = make([]byte, 0, 64<<10)
			}
			out = append(out, line[last:start+1]...)
			last = k
		}
		i = k + 1
	}
	if out == nil {
		return line
	}
	return append(out, line[last:]...)
}

// bigBinary: the start of a long string is base64 or a base64 data: URL.
func bigBinary(s []byte) bool {
	return isBase64(s) || bytes.HasPrefix(s, []byte("data:")) && bytes.Contains(s, []byte(";base64,"))
}

func isBase64(b []byte) bool {
	for _, c := range b {
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' || c == '=') {
			return false
		}
	}
	return true
}

// replDispatch remembers, per log, which REPL call started script #N, so output that arrives in a later
// request (incremental reads) still finds its call.
var replDispatch sync.Map // log path -> *replMap

type replMap struct {
	sync.Mutex
	m map[int]string
}

// linkREPL attaches the output of REPL scripts that came back later (in a Poll result or a poll_events
// attachment) to the REPL call that started them, and drops the "(dispatched #N)" placeholders. remember:
// store what this page taught (not for older pages: script numbers start over when the REPL restarts).
func linkREPL(path string, items []TranscriptItem, remember bool) []TranscriptItem {
	v, _ := replDispatch.LoadOrStore(path, &replMap{m: map[int]string{}})
	rm := v.(*replMap)
	rm.Lock()
	defer rm.Unlock()
	local := map[int]string{}
	out := items[:0]
	for _, it := range items {
		switch {
		case it.dispatched > 0:
			local[it.dispatched] = it.Ref
			if remember {
				rm.m[it.dispatched] = it.Ref
			}
			continue
		case it.replEval > 0:
			ref, ok := local[it.replEval]
			if !ok {
				ref, ok = rm.m[it.replEval]
			}
			if ok {
				it.Ref, it.Name = ref, ""
			}
			it.replEval = 0
		}
		out = append(out, it)
	}
	return out
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	i := n
	for i > 0 && i < len(s) && s[i]&0xC0 == 0x80 { // don't cut inside a UTF-8 character
		i--
	}
	return s[:i] + "\n… (" + strconv.Itoa(len(s)-i) + " more characters)"
}

// headLine: the first line of s, with " …" when there is more.
func headLine(s string) string {
	s = strings.TrimSpace(s)
	if line, _, ok := strings.Cut(s, "\n"); ok {
		return line + " …"
	}
	return s
}

// toolSummary: one line saying what a tool call does, plus a longer detail.
func toolSummary(input map[string]any) (string, string) {
	str := func(k string) string { s, _ := input[k].(string); return s }
	first := ""
	for _, k := range []string{"description", "title", "command", "cmd", "file_path", "path", "pattern", "query", "url", "prompt", "skill", "code", "task_name", "message"} {
		if s := strings.TrimSpace(str(k)); s != "" && !strings.HasPrefix(s, "gAAAA") {
			first = s
			break
		}
	}
	var detail string
	for _, k := range []string{"command", "cmd", "code", "file_path", "pattern", "prompt", "old_string", "new_string", "content", "message"} {
		if s := str(k); s != "" && s != first && !strings.HasPrefix(s, "gAAAA") { // gAAAA…: Codex's encrypted payloads
			detail += s + "\n"
		}
	}
	if first == "" && len(input) > 0 {
		shown := make(map[string]any, len(input))
		for k, v := range input {
			if s, ok := v.(string); ok && strings.HasPrefix(s, "gAAAA") {
				v = "…"
			}
			shown[k] = v
		}
		b, _ := json.Marshal(shown)
		first = string(b)
	}
	if strings.Contains(first, "\n") {
		if detail == "" {
			detail = first
		}
		first = headLine(first)
	}
	return clip(first, 300), clip(strings.TrimSpace(detail), 3000)
}

// describeTool: the summary line and detail of a tool call, with readable forms for edits (a -/+ diff),
// todo lists (a checklist), questions, subagents and REPL scripts; toolSummary for the rest.
func describeTool(name string, in map[string]any) (string, string) {
	str := func(k string) string { s, _ := in[k].(string); return s }
	switch name {
	case "REPL":
		code := str("code")
		if d := strings.TrimSpace(str("description")); d != "" {
			return clip(headLine(d), 300), clip(code, 3000)
		}
		return clip(headLine(code), 300), clip(code, 3000)
	case "TodoWrite", "update_steps", "update_plan":
		return checklist(in)
	case "AskUserQuestion", "ask_question", "request_user_input_async", "request_user_input":
		return questions(in)
	case "Agent", "Task", "invoke_subagent", "spawn_agent":
		text := strings.TrimSpace(str("description"))
		for _, k := range []string{"Role", "task_name", "subagent_type"} {
			if text == "" {
				text = strings.TrimSpace(str(k))
			}
		}
		if t := str("subagent_type"); t != "" && t != text {
			text += " (" + t + ")"
		}
		p := str("prompt")
		if strings.HasPrefix(p, "gAAAA") {
			p = ""
		}
		if text == "" {
			text = headLine(p)
		}
		return clip(text, 300), clip(p, 3000)
	case "send_message", "followup_task", "SendMessage":
		to, msg := "", ""
		for _, k := range []string{"target", "Recipient", "to", "task_name"} {
			if to == "" {
				to = str(k)
			}
		}
		for _, k := range []string{"message", "prompt", "Message"} {
			if s := str(k); msg == "" && !strings.HasPrefix(s, "gAAAA") {
				msg = s
			}
		}
		if to == "" {
			break
		}
		text := "To " + to
		if msg != "" {
			text += ": " + headLine(msg)
		}
		return clip(text, 300), clip(msg, 3000)
	case "MultiEdit":
		var b strings.Builder
		edits, _ := in["edits"].([]any)
		for _, e := range edits {
			m, _ := e.(map[string]any)
			o, _ := m["old_string"].(string)
			n, _ := m["new_string"].(string)
			b.WriteString(editDiff(o, n))
		}
		return clip(str("file_path"), 300), clip(b.String(), 6000)
	}
	if o, n := str("old_string"), str("new_string"); (o != "" || n != "") && str("file_path") != "" { // Edit, agy edit_file
		return clip(str("file_path"), 300), clip(editDiff(o, n), 6000)
	}
	if chunks, ok := in["ReplacementChunks"].([]any); ok && str("file_path") != "" { // agy replace_file_content
		var b strings.Builder
		for _, c := range chunks {
			m, _ := c.(map[string]any)
			o, _ := m["TargetContent"].(string)
			n, _ := m["ReplacementContent"].(string)
			b.WriteString(editDiff(o, n))
		}
		return clip(str("file_path"), 300), clip(b.String(), 6000)
	}
	if c := str("content"); c != "" && str("file_path") != "" { // Write, agy write_file
		return clip(str("file_path"), 300), clip(c, 3000)
	}
	return toolSummary(in)
}

// editDiff: old → new as a unified-ish diff: a "@@" line, up to 3 unchanged lines around the -/+ lines.
func editDiff(old, new string) string {
	a, b := strings.Split(old, "\n"), strings.Split(new, "\n")
	p := 0
	for p < len(a) && p < len(b) && a[p] == b[p] {
		p++
	}
	s := 0
	for s < len(a)-p && s < len(b)-p && a[len(a)-1-s] == b[len(b)-1-s] {
		s++
	}
	var out strings.Builder
	out.WriteString("@@\n")
	for _, l := range a[max(0, p-3):p] {
		out.WriteString(" " + l + "\n")
	}
	for _, l := range a[p : len(a)-s] {
		out.WriteString("-" + l + "\n")
	}
	for _, l := range b[p : len(b)-s] {
		out.WriteString("+" + l + "\n")
	}
	for _, l := range a[len(a)-s : min(len(a), len(a)-s+3)] {
		out.WriteString(" " + l + "\n")
	}
	return out.String()
}

// checklist: a todo list or plan (Claude TodoWrite {todos:[{content,status}]}, agy update_steps
// {steps:[{title,status}]}, Codex update_plan {plan:[{step,status}]}) as "[x] / [~] / [ ]" lines.
func checklist(in map[string]any) (string, string) {
	var list []any
	for _, k := range []string{"todos", "steps", "plan"} {
		if l, ok := in[k].([]any); ok {
			list = l
			break
		}
	}
	var b strings.Builder
	done, active := 0, ""
	for _, x := range list {
		m, _ := x.(map[string]any)
		text := ""
		for _, k := range []string{"content", "title", "step"} {
			if s, _ := m[k].(string); s != "" {
				text = s
				break
			}
		}
		mark := "[ ] "
		switch st, _ := m["status"].(string); strings.ToLower(st) {
		case "completed", "done":
			mark = "[x] "
			done++
		case "in_progress":
			mark = "[~] "
			if active == "" {
				active = text
			}
		}
		b.WriteString(mark + text + "\n")
	}
	text := fmt.Sprintf("Todo list: %d of %d done", done, len(list))
	if active != "" {
		text += " · now: " + active
	}
	if e, _ := in["explanation"].(string); e != "" {
		b.WriteString("\n" + e)
	}
	return clip(text, 300), clip(strings.TrimSpace(b.String()), 3000)
}

// questions: Claude AskUserQuestion {questions:[{question,header,options:[{label,description}]}]},
// agy ask_question {questions:[{question,options:[string]}]}, Codex request_user_input {questions:[{title,options}]}.
func questions(in map[string]any) (string, string) {
	qs, _ := in["questions"].([]any)
	var b strings.Builder
	first := ""
	for i, x := range qs {
		m, _ := x.(map[string]any)
		q := ""
		for _, k := range []string{"question", "title", "prompt"} {
			if s, _ := m[k].(string); s != "" {
				q = s
				break
			}
		}
		if first == "" {
			first = q
		}
		if i > 0 {
			b.WriteString("\n")
		}
		b.WriteString(q + "\n")
		opts, _ := m["options"].([]any)
		for _, o := range opts {
			switch o := o.(type) {
			case string:
				b.WriteString("  - " + o + "\n")
			case map[string]any:
				l, _ := o["label"].(string)
				if d, _ := o["description"].(string); d != "" {
					l += " — " + d
				}
				b.WriteString("  - " + l + "\n")
			}
		}
	}
	if first == "" {
		return toolSummary(in)
	}
	first = headLine(first)
	if len(qs) > 1 {
		first += fmt.Sprintf(" (+%d more)", len(qs)-1)
	}
	return clip(first, 300), clip(strings.TrimSpace(b.String()), 4000)
}

// absPath makes a tool's file path absolute: ~/ is the home directory, relative paths are under cwd (left
// as they are when cwd is unknown).
func absPath(p, cwd string) string {
	p = strings.TrimSpace(p)
	switch {
	case p == "":
		return ""
	case strings.HasPrefix(p, "~/"):
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, p[2:])
		}
	case !filepath.IsAbs(p) && cwd != "":
		return filepath.Join(cwd, p)
	}
	return p
}

// virtualShown: besides fileTools, the calls of a REPL script shown on their own (see claudeItems).
var virtualShown = map[string]bool{"AskUserQuestion": true, "Agent": true, "Task": true, "SendMessage": true, "Skill": true, "TodoWrite": true}

// fileTools: tools whose file_path (or notebook_path) is the file they write, edit, read or publish.
var fileTools = map[string]bool{
	"Write": true, "Edit": true, "MultiEdit": true, "Read": true, "NotebookEdit": true, "NotebookRead": true, "Artifact": true,
	"read_file": true, "write_file": true, "edit_file": true, "view_file": true, "write_to_file": true,
	"replace_file_content": true, "multi_replace_file_content": true, "create_file": true,
}

func toolPath(name string, in map[string]any, cwd string) string {
	if !fileTools[name] {
		return ""
	}
	for _, k := range []string{"file_path", "notebook_path"} {
		if s, _ := in[k].(string); s != "" {
			return absPath(s, cwd)
		}
	}
	return ""
}

// flattenText: a tool result's content (a string, or blocks with text) as plain text.
func flattenText(v any) string {
	switch c := v.(type) {
	case string:
		return c
	case []any:
		var parts []string
		for _, b := range c {
			m, _ := b.(map[string]any)
			if t, _ := m["text"].(string); t != "" {
				parts = append(parts, t)
			} else if m["type"] == "image" || m["type"] == "input_image" {
				parts = append(parts, "[image]")
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

func between(s, a, b string) string {
	_, rest, ok := strings.Cut(s, a)
	if !ok {
		return ""
	}
	v, _, _ := strings.Cut(rest, b)
	return v
}

// ---- Claude Code ----

type claudeBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	Thinking  string          `json:"thinking"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Input     json.RawMessage `json:"input"`
	ToolUseID string          `json:"tool_use_id"`
	IsError   bool            `json:"is_error"`
	Content   json.RawMessage `json:"content"`
	ToolName  string          `json:"tool_name"` // tool_reference
}

type claudeLine struct {
	Type             string `json:"type"`
	IsMeta           bool   `json:"isMeta"`
	IsSidechain      bool   `json:"isSidechain"`
	IsCompactSummary bool   `json:"isCompactSummary"`
	IsVirtual        bool   `json:"isVirtual"` // a tool call made by a REPL script (its code is shown already)
	Timestamp        string `json:"timestamp"`
	Subtype          string `json:"subtype"`
	Content          string `json:"content"`
	Cwd              string `json:"cwd"`
	Message          struct {
		Content json.RawMessage `json:"content"`
	} `json:"message"`
	Attachment *struct {
		Type      string   `json:"type"`
		Prompt    string   `json:"prompt"`
		PollCall  string   `json:"pollCall"`
		Envelopes []string `json:"envelopes"`
		Met       bool     `json:"met"`
		Condition string   `json:"condition"`
		Reason    string   `json:"reason"`
	} `json:"attachment"`
}

// claudeSkip: line types that never show (most of the log: api-request*, queue-operation, mode, …). They
// start with {"type":"…", so they are skipped without parsing the line.
func claudeSkip(l []byte) bool {
	const p = `{"type":"`
	if !bytes.HasPrefix(l, []byte(p)) {
		return false
	}
	t, _, _ := bytes.Cut(l[len(p):], []byte{'"'})
	switch string(t) {
	case "user", "assistant", "system", "attachment":
		return false
	}
	return true
}

var dispatchedRe = regexp.MustCompile(`^\(dispatched #(\d+)\)`)

func (tp *transcriptParser) claudeItems(line []byte) []TranscriptItem {
	if claudeSkip(line) {
		return nil
	}
	var e claudeLine
	if json.Unmarshal(line, &e) != nil || e.IsSidechain {
		return nil
	}
	ts := e.Timestamp
	cwd := e.Cwd
	if cwd == "" {
		cwd = tp.cwd
	}
	switch e.Type {
	case "system":
		var t string
		switch e.Subtype {
		case "local_command":
			t = strings.NewReplacer("<local-command-stdout>", "", "</local-command-stdout>", "", "<local-command-stderr>", "", "</local-command-stderr>", "").Replace(e.Content)
		case "away_summary":
			t = "Recap: " + strings.TrimSuffix(strings.TrimSpace(e.Content), "(turn off recaps in /config)")
		case "informational", "agents_killed":
			t = e.Content
		}
		if t = strings.TrimSpace(t); t != "" {
			return []TranscriptItem{{Role: "system", Text: clip(t, 2000), TS: ts}}
		}
		return nil
	case "attachment":
		return claudeAttachment(&e)
	case "user", "assistant":
	default:
		return nil
	}
	if e.IsCompactSummary {
		var s string
		json.Unmarshal(e.Message.Content, &s)
		return []TranscriptItem{{Role: "system", Text: "Context compacted: the conversation so far was summarized", Detail: clip(s, 6000), TS: ts}}
	}
	if e.IsMeta || len(e.Message.Content) == 0 {
		return nil
	}
	var s string
	if json.Unmarshal(e.Message.Content, &s) == nil {
		return claudeUserText(s, ts)
	}
	var blocks []claudeBlock
	if json.Unmarshal(e.Message.Content, &blocks) != nil {
		return nil
	}
	var out []TranscriptItem
	for _, b := range blocks {
		switch b.Type {
		case "text":
			if e.Type == "user" {
				out = append(out, claudeUserText(b.Text, ts)...)
			} else if strings.TrimSpace(b.Text) != "" {
				out = append(out, TranscriptItem{Role: "assistant", Text: b.Text, TS: ts})
			}
		case "thinking":
			if strings.TrimSpace(b.Thinking) != "" {
				out = append(out, TranscriptItem{Role: "thinking", Text: clip(b.Thinking, 4000), TS: ts})
			}
		case "image":
			out = append(out, TranscriptItem{Role: e.Type, Text: "[image]", TS: ts})
		case "tool_use":
			if b.Name == "Poll" { // its output is shown with the REPL call it belongs to (linkREPL)
				continue
			}
			// Calls a REPL script made: only the ones about files (a diff, a file to preview) and questions add
			// something to the script's code; their results are empty (the script's own output has them).
			if e.IsVirtual && !fileTools[b.Name] && !virtualShown[b.Name] {
				continue
			}
			var in map[string]any
			json.Unmarshal(b.Input, &in)
			text, detail := describeTool(b.Name, in)
			out = append(out, TranscriptItem{Role: "tool", Name: b.Name, Text: text, Detail: detail, Ref: b.ID, Path: toolPath(b.Name, in, cwd), TS: ts})
			if e.IsVirtual {
				out = append(out, TranscriptItem{Role: "result", Ref: b.ID, TS: ts})
			}
		case "tool_result":
			if r := claudeResult(b, ts); !e.IsVirtual || len(r) != 1 || r[0].Text != "" {
				out = append(out, r...)
			}
		}
	}
	return out
}

// claudeResult: a tool_result block. REPL "(dispatched #N)" becomes a placeholder for linkREPL; results
// holding REPL events (Poll, or a REPL call that waited for its script) become one result per script.
func claudeResult(b claudeBlock, ts string) []TranscriptItem {
	text, images := claudeResultText(b.Content)
	if m := dispatchedRe.FindStringSubmatch(text); m != nil {
		n, _ := strconv.Atoi(m[1])
		return []TranscriptItem{{Role: "result", Ref: b.ToolUseID, TS: ts, dispatched: n}}
	}
	if strings.Contains(text, "<event ") {
		if items := replEvents([]string{text}, b.ToolUseID, ts); items != nil {
			if images > 0 && len(items) > 0 {
				it := &items[len(items)-1]
				it.Text = strings.TrimSpace(it.Text + strings.Repeat("\n[image]", images))
			}
			return items
		}
	}
	if strings.HasPrefix(text, "(no pending events)") && images == 0 { // an empty Poll
		return nil
	}
	if strings.HasPrefix(text, "Async agent launched successfully") {
		text = "Started in the background."
	}
	text = strings.TrimSpace(text + strings.Repeat("\n[image]", images))
	return []TranscriptItem{{Role: "result", Text: clip(text, transcriptMaxOut), Ref: b.ToolUseID, Err: b.IsError, TS: ts}}
}

// claudeResultText: a tool_result's content (a string or blocks) as text, and how many images it had.
func claudeResultText(raw json.RawMessage) (string, int) {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, 0
	}
	var blocks []claudeBlock
	json.Unmarshal(raw, &blocks)
	var parts []string
	images := 0
	for _, x := range blocks {
		switch x.Type {
		case "text":
			parts = append(parts, x.Text)
		case "image":
			images++
		case "document":
			parts = append(parts, "[document]")
		case "tool_reference":
			parts = append(parts, "Loaded tool "+x.ToolName)
		}
	}
	return strings.Join(parts, "\n"), images
}

var (
	eventRe     = regexp.MustCompile(`(?s)<event\b([^>]*)>(.*?)</event>`)
	attrRe      = regexp.MustCompile(`(\w+)="([^"]*)"`)
	eventPartRe = regexp.MustCompile(`(?s)<(log|result|error)>(.*?)</(?:log|result|error)>`)
	tagRe       = regexp.MustCompile(`<[^>]+>`)
)

// replEvents: the <event kind="repl-eval" eval="N"> elements (a script's <log>, <result>, <error>, with
// &lt; &gt; &amp; escaped) of a Poll result or a poll_events attachment, one result item each, which
// linkREPL moves to the REPL call that started script N (or, unknown, they stay results named "Poll");
// other events (a finished background task, …) become "Poll" results of their own; status lines are dropped.
// Returns nil when there are no events.
func replEvents(texts []string, ref, ts string) []TranscriptItem {
	var out []TranscriptItem
	found := false
	for _, t := range texts {
		for _, m := range eventRe.FindAllStringSubmatch(t, -1) {
			found = true
			attrs := map[string]string{}
			for _, a := range attrRe.FindAllStringSubmatch(m[1], -1) {
				attrs[a[1]] = a[2]
			}
			switch attrs["kind"] {
			case "repl-eval":
				var parts []string
				isErr := false
				for _, p := range eventPartRe.FindAllStringSubmatch(m[2], -1) {
					if p[1] == "error" {
						isErr = true
					}
					if v := strings.TrimSpace(html.UnescapeString(p[2])); v != "" {
						parts = append(parts, v)
					}
				}
				n, _ := strconv.Atoi(attrs["eval"])
				out = append(out, TranscriptItem{Role: "result", Name: "Poll", Text: clip(strings.Join(parts, "\n"), transcriptMaxOut), Ref: ref, Err: isErr, TS: ts, replEval: n})
			case "repl-status", "":
			default:
				if v := strings.TrimSpace(html.UnescapeString(tagRe.ReplaceAllString(m[2], ""))); v != "" {
					out = append(out, TranscriptItem{Role: "result", Name: "Poll", Text: clip(attrs["kind"]+": "+v, transcriptMaxOut), Ref: ref, TS: ts})
				}
			}
		}
	}
	if !found {
		return nil
	}
	if out == nil {
		out = []TranscriptItem{}
	}
	return out
}

func claudeAttachment(e *claudeLine) []TranscriptItem {
	a, ts := e.Attachment, e.Timestamp
	if a == nil {
		return nil
	}
	switch a.Type {
	case "queued_command": // typed while the agent was busy, or a background task's notification
		return claudeUserText(a.Prompt, ts)
	case "poll_events": // REPL output delivered without a Poll call (with one, the Poll result has it)
		if a.PollCall == "" && len(a.Envelopes) > 0 {
			return replEvents(a.Envelopes, "", ts)
		}
	case "goal_status":
		if a.Met {
			return []TranscriptItem{{Role: "system", Text: "Goal met: " + clip(a.Condition, 300), Detail: clip(a.Reason, 3000), TS: ts}}
		}
	}
	return nil
}

var tagStripper = strings.NewReplacer("<command-name>", "", "</command-name>", "", "<command-args>", "", "</command-args>", "")

// claudeUserText: what the person typed; slash commands and background-task notifications as short system
// lines; ! shell commands; interruptions; harness-injected blocks dropped.
func claudeUserText(s, ts string) []TranscriptItem {
	t := strings.TrimSpace(s)
	switch {
	case t == "":
		return nil
	case strings.HasPrefix(t, "[Request interrupted by user"):
		return []TranscriptItem{{Role: "system", Text: "Interrupted", TS: ts}}
	case strings.Contains(t, "<command-name>"):
		name, args := between(t, "<command-name>", "</command-name>"), between(t, "<command-args>", "</command-args>")
		return []TranscriptItem{{Role: "system", Text: strings.TrimSpace(tagStripper.Replace(name + " " + args)), TS: ts}}
	case strings.HasPrefix(t, "<task-notification>"):
		sum := strings.TrimSpace(between(t, "<summary>", "</summary>"))
		if sum == "" {
			sum = "Background task " + strings.TrimSpace(between(t, "<status>", "</status>"))
		}
		return []TranscriptItem{{Role: "system", Text: clip(sum, 300), Detail: clip(strings.TrimSpace(between(t, "<result>", "</result>")), 6000), TS: ts}}
	case strings.HasPrefix(t, "<bash-input>"):
		return []TranscriptItem{{Role: "user", Text: "! " + between(t, "<bash-input>", "</bash-input>"), TS: ts}}
	case strings.HasPrefix(t, "<bash-stdout>"):
		out := strings.TrimSpace(between(t, "<bash-stdout>", "</bash-stdout>") + "\n" + between(t, "<bash-stderr>", "</bash-stderr>"))
		if out == "" {
			return nil
		}
		return []TranscriptItem{{Role: "system", Text: clip(out, 2000), TS: ts}}
	case strings.HasPrefix(t, "<"): // <system-reminder>, <local-command-stdout>, …
		return nil
	}
	return []TranscriptItem{{Role: "user", Text: s, TS: ts}}
}

// ---- Codex ----

type codexPayload struct {
	Type      string          `json:"type"`
	Role      string          `json:"role"`
	Name      string          `json:"name"`
	CallID    string          `json:"call_id"`
	Arguments string          `json:"arguments"`
	Input     string          `json:"input"`
	Content   json.RawMessage `json:"content"`
	Summary   []struct {
		Text string `json:"text"`
	} `json:"summary"`
	Action    json.RawMessage `json:"action"`
	Output    json.RawMessage `json:"output"`
	Cwd       string          `json:"cwd"`
	Author    string          `json:"author"`
	Recipient string          `json:"recipient"`
	Message   string          `json:"message"`
}

func (tp *transcriptParser) codexItems(line []byte) []TranscriptItem {
	var e struct {
		Timestamp string       `json:"timestamp"`
		Type      string       `json:"type"`
		Payload   codexPayload `json:"payload"`
	}
	if json.Unmarshal(line, &e) != nil {
		return nil
	}
	ts, p := e.Timestamp, &e.Payload
	switch e.Type {
	case "session_meta", "turn_context":
		if p.Cwd != "" && tp.cwd == "" {
			tp.cwd = p.Cwd
		}
		return nil
	case "compacted":
		return []TranscriptItem{{Role: "system", Text: "Context compacted", TS: ts}}
	case "event_msg": // mostly repeats response_item; only what it alone says
		switch p.Type {
		case "turn_aborted":
			return []TranscriptItem{{Role: "system", Text: "Interrupted", TS: ts}}
		case "error":
			if p.Message != "" {
				return []TranscriptItem{{Role: "system", Text: clip(p.Message, 2000), Err: true, TS: ts}}
			}
		}
		return nil
	case "response_item":
	default:
		return nil
	}
	switch p.Type {
	case "message":
		var content any
		json.Unmarshal(p.Content, &content)
		t := flattenText(content)
		switch p.Role {
		case "assistant":
			if strings.TrimSpace(t) == "" {
				return nil
			}
			if tp.guardianReview && strings.HasPrefix(strings.TrimSpace(t), "{") {
				var review ApprovalReview
				if json.Unmarshal([]byte(t), &review) == nil &&
					review.Outcome != "" && review.RiskLevel != "" &&
					review.UserAuthorization != "" && review.Rationale != "" {
					return []TranscriptItem{{Role: "approval", Text: t, Review: &review, TS: ts}}
				}
			}
			return []TranscriptItem{{Role: "assistant", Text: t, TS: ts}}
		case "user":
			tt := strings.TrimSpace(t)
			if tt == "" || strings.HasPrefix(tt, "<") || strings.HasPrefix(tt, "# AGENTS.md") {
				return nil
			}
			return []TranscriptItem{{Role: "user", Text: t, TS: ts}}
		}
	case "agent_message": // between the main agent and its subagents; the payload itself is encrypted
		var content any
		json.Unmarshal(p.Content, &content)
		kind := strings.TrimSpace(between(flattenText(content), "Message Type:", "\n"))
		text := "Message to " + p.Recipient
		if strings.Count(p.Author, "/") > strings.Count(p.Recipient, "/") {
			text = "Message from " + p.Author
		}
		if kind != "" {
			text += " (" + strings.ToLower(strings.ReplaceAll(kind, "_", " ")) + ")"
		}
		return []TranscriptItem{{Role: "system", Text: text, TS: ts}}
	case "reasoning":
		var parts []string
		for _, s := range p.Summary {
			if s.Text != "" {
				parts = append(parts, s.Text)
			}
		}
		if len(parts) > 0 {
			return []TranscriptItem{{Role: "thinking", Text: clip(strings.Join(parts, "\n\n"), 4000), TS: ts}}
		}
	case "function_call", "custom_tool_call", "local_shell_call":
		return []TranscriptItem{tp.codexCall(p, ts)}
	case "web_search_call":
		var a struct {
			Query string `json:"query"`
			URL   string `json:"url"`
		}
		json.Unmarshal(p.Action, &a)
		text := a.Query
		if text == "" {
			text = a.URL
		}
		if text == "" {
			return nil
		}
		return []TranscriptItem{{Role: "tool", Name: "web_search", Text: clip(text, 300), TS: ts}}
	case "function_call_output", "custom_tool_call_output", "local_shell_call_output":
		text, isErr := codexOutput(p.Output)
		return []TranscriptItem{{Role: "result", Text: clip(text, transcriptMaxOut), Ref: p.CallID, Err: isErr, TS: ts}}
	}
	return nil
}

// jsLit matches a JavaScript string literal: "…", '…' or `…`.
const jsLit = `("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|` + "`(?:[^`\\\\]|\\\\.)*`)"

var (
	jsCmdRe    = regexp.MustCompile(`(?s)(?:"cmd"|\bcmd|"command"|\bcommand)\s*:\s*` + jsLit)
	jsPatchRe  = regexp.MustCompile(`(?s)tools\.apply_patch\(\s*` + jsLit)
	jsLitRe    = regexp.MustCompile(jsLit)
	jsMapCmdRe = regexp.MustCompile(`(?s)\[([^\[\]]*)\]\s*\.map\(\s*(?:async\s*)?\(?\s*\w+\s*\)?\s*=>[^;]*?tools\.exec_command`)
	jsToolRe   = regexp.MustCompile(`tools\.(\w+)\(`)
	patchFile  = regexp.MustCompile(`(?m)^\*\*\* (Add|Update|Delete) File: (.+)$`)
)

// jsString decodes a JavaScript string literal well enough for display.
func jsString(lit string) string {
	if len(lit) < 2 {
		return lit
	}
	if lit[0] == '"' {
		var s string
		if json.Unmarshal([]byte(lit), &s) == nil {
			return s
		}
	}
	r := strings.NewReplacer(`\n`, "\n", `\t`, "\t", "\\`", "`", `\'`, "'", `\"`, "\"", `\$`, "$", `\\`, "\\")
	return r.Replace(lit[1 : len(lit)-1])
}

// codexCall: a Codex tool call. The newer Codex runs most tools through "exec", a JavaScript cell such as
// text(await tools.exec_command({cmd:"ls"})): shell commands and patches are pulled out of it.
func (tp *transcriptParser) codexCall(p *codexPayload, ts string) TranscriptItem {
	var in map[string]any
	switch {
	case p.Arguments != "":
		if json.Unmarshal([]byte(p.Arguments), &in) != nil {
			in = map[string]any{"code": p.Arguments}
		}
	case p.Input != "":
		in = map[string]any{"code": p.Input}
	case len(p.Action) > 0:
		json.Unmarshal(p.Action, &in)
	}
	if in == nil {
		in = map[string]any{}
	}
	if cmd, ok := in["command"].([]any); ok { // shell: ["bash","-lc","…"]
		if len(cmd) > 0 {
			in["command"], _ = cmd[len(cmd)-1].(string)
		}
	}
	name := p.Name
	if name == "" {
		name = "shell"
	}
	it := TranscriptItem{Role: "tool", Name: name, Ref: p.CallID, TS: ts}
	code, _ := in["code"].(string)
	if name == "apply_patch" && code != "" {
		it.Text, it.Detail, it.Path = tp.patchSummary(code)
		return it
	}
	if name == "exec" && code != "" {
		if m := jsPatchRe.FindStringSubmatch(code); m != nil {
			it.Name = "apply_patch"
			it.Text, it.Detail, it.Path = tp.patchSummary(jsString(m[1]))
			return it
		}
		var cmds []string
		for _, m := range jsCmdRe.FindAllStringSubmatch(code, -1) {
			cmds = append(cmds, jsString(m[1]))
		}
		if m := jsMapCmdRe.FindStringSubmatch(code); len(cmds) == 0 && m != nil { // ['ls','pwd'].map(cmd => tools.exec_command({cmd}))
			for _, l := range jsLitRe.FindAllString(m[1], -1) {
				cmds = append(cmds, jsString(l))
			}
		}
		if len(cmds) > 0 {
			it.Name = "shell"
			it.Text = clip(headLine(strings.Join(cmds, "; ")), 300)
			it.Detail = clip(strings.Join(cmds, "\n"), 3000)
			if len(cmds) > 1 || strings.Count(code, "tools.") > 1 {
				it.Detail = clip(code, 3000)
			}
			return it
		}
		if m := jsToolRe.FindStringSubmatch(code); m != nil {
			it.Name = m[1]
		}
	}
	it.Text, it.Detail = describeTool(name, in)
	return it
}

// patchSummary: an apply_patch patch as "Edit a.go, b.go", the patch itself as the detail, and the first
// added or updated file as the path.
func (tp *transcriptParser) patchSummary(patch string) (text, detail, path string) {
	var files []string
	for _, m := range patchFile.FindAllStringSubmatch(patch, -1) {
		f := strings.TrimSpace(m[2])
		files = append(files, f)
		if path == "" && m[1] != "Delete" {
			path = absPath(f, tp.cwd)
		}
	}
	text = "Edit " + strings.Join(files, ", ")
	if len(files) == 0 {
		text = "Patch"
	}
	return clip(text, 300), clip(patch, 6000), path
}

// codexOutput: a tool output as text. Exec cells answer "Script completed\nWall time …\nOutput:\n" and then
// the inner tools' answers; exec_command's is a JSON object with the command's output and exit code.
func codexOutput(raw json.RawMessage) (string, bool) {
	var out any
	json.Unmarshal(raw, &out)
	if s, ok := out.(string); ok && strings.HasPrefix(s, "{") { // sometimes {"output": "...", "metadata": …} as a string
		var o struct {
			Output string `json:"output"`
		}
		if json.Unmarshal([]byte(s), &o) == nil && o.Output != "" {
			return o.Output, false
		}
	}
	parts, ok := out.([]any)
	if !ok {
		return flattenText(out), false
	}
	var texts []string
	isErr := false
	for _, x := range parts {
		m, _ := x.(map[string]any)
		t, _ := m["text"].(string)
		switch {
		case t == "":
			if m["type"] == "input_image" || m["type"] == "image" {
				texts = append(texts, "[image]")
			}
		case strings.HasPrefix(t, "Script running"):
			texts = append(texts, headLine(t))
		case strings.HasPrefix(t, "Script completed") || strings.HasPrefix(t, "Script failed"):
			isErr = isErr || strings.HasPrefix(t, "Script failed")
			if _, rest, ok := strings.Cut(t, "Output:\n"); ok && strings.TrimSpace(rest) != "" {
				texts = append(texts, strings.TrimSpace(rest))
			}
		default:
			if strings.HasPrefix(t, "{") {
				var o struct {
					Output   *string `json:"output"`
					ExitCode *int    `json:"exit_code"`
				}
				if json.Unmarshal([]byte(t), &o) == nil && o.Output != nil {
					s := strings.TrimRight(*o.Output, "\n")
					if o.ExitCode != nil && *o.ExitCode != 0 {
						s += fmt.Sprintf("\n[exit %d]", *o.ExitCode)
					}
					texts = append(texts, s)
					continue
				}
			}
			texts = append(texts, t)
		}
	}
	return strings.TrimSpace(strings.Join(texts, "\n")), isErr
}

// ---- Antigravity ----

// agyItems: one step of an Antigravity trajectory log. Steps: USER_INPUT (the prompt inside <USER_REQUEST>),
// PLANNER_RESPONSE (model turn: content, thinking, tool_calls), GENERIC (a tool's output; the outputs of the
// N calls of the planner step s are the steps s+1 … s+N, so Ref is the step index), SYSTEM_MESSAGE (harness
// reminders, skipped).
func (tp *transcriptParser) agyItems(line []byte) []TranscriptItem {
	var e struct {
		Step      int    `json:"step_index"`
		Type      string `json:"type"`
		Status    string `json:"status"`
		CreatedAt string `json:"created_at"`
		Content   string `json:"content"`
		Thinking  string `json:"thinking"`
		ToolCalls []struct {
			Name string          `json:"name"`
			Args json.RawMessage `json:"args"`
		} `json:"tool_calls"`
	}
	if json.Unmarshal(line, &e) != nil {
		return nil
	}
	ts := e.CreatedAt
	switch e.Type {
	case "USER_INPUT":
		t := e.Content
		if strings.Contains(t, "<USER_REQUEST>") {
			t = between(t, "<USER_REQUEST>", "</USER_REQUEST>")
		}
		if t = strings.TrimSpace(t); t != "" {
			return []TranscriptItem{{Role: "user", Text: t, TS: ts}}
		}
	case "PLANNER_RESPONSE":
		var out []TranscriptItem
		if t := strings.TrimSpace(e.Thinking); t != "" {
			out = append(out, TranscriptItem{Role: "thinking", Text: clip(t, 4000), TS: ts})
		}
		if strings.TrimSpace(e.Content) != "" {
			out = append(out, TranscriptItem{Role: "assistant", Text: e.Content, TS: ts})
		}
		for i, c := range e.ToolCalls {
			in, path := agyToolInput(c.Args)
			text, detail := describeTool(c.Name, in)
			if !fileTools[c.Name] {
				path = ""
			}
			out = append(out, TranscriptItem{Role: "tool", Name: c.Name, Text: text, Detail: detail, Ref: strconv.Itoa(e.Step + 1 + i), Path: absPath(path, tp.cwd), TS: ts})
		}
		return out
	case "GENERIC":
		return []TranscriptItem{{Role: "result", Text: clip(agyResultText(e.Content), transcriptMaxOut), Ref: strconv.Itoa(e.Step), Err: e.Status == "ERROR", TS: ts}}
	}
	return nil
}

// agyToolInput maps agy's tool arguments onto the keys describeTool knows, and returns the file the call is
// about. In transcript.jsonl (not _full) every value is itself JSON-encoded ("\"git status\""), so string
// values are decoded once more.
func agyToolInput(raw json.RawMessage) (map[string]any, string) {
	var args map[string]any
	if json.Unmarshal(raw, &args) != nil {
		return map[string]any{}, ""
	}
	keys := map[string]string{
		"toolSummary": "description", "CommandLine": "command", "Path": "file_path", "TargetFile": "file_path",
		"AbsolutePath": "file_path", "Target": "old_string", "Replacement": "new_string",
		"Content": "content", "CodeContent": "content", "Prompt": "prompt", "Message": "prompt", "Query": "query",
		"Url": "url", "URL": "url",
	}
	in := make(map[string]any, len(args))
	for k, v := range args {
		if s, ok := v.(string); ok && strings.HasPrefix(s, "\"") {
			var u string
			if json.Unmarshal([]byte(s), &u) == nil {
				v = u
			}
		}
		if nk, ok := keys[k]; ok {
			k = nk
		}
		in[k] = v
	}
	path, _ := in["file_path"].(string)
	if path != "" && in["StartLine"] != nil { // read_file with a line range
		in["file_path"] = path + ":" + fmt.Sprint(in["StartLine"]) + "-" + fmt.Sprint(in["EndLine"])
	}
	return in, path
}

// agyResultText: a tool output without the "Created At: …" / "Completed At: …" header lines agy puts first.
func agyResultText(s string) string {
	for {
		line, rest, ok := strings.Cut(s, "\n")
		if !ok || !(strings.HasPrefix(line, "Created At: ") || strings.HasPrefix(line, "Completed At: ")) {
			return strings.TrimSpace(s)
		}
		s = rest
	}
}

// HerdrTranscript handles GET /api/herdr/transcript?t=<terminal, or session:<agent>/<id>[cwd] for a past session>&off=<byte offset: the "next" of the last answer>, or
// &before=<byte offset: the "prev" of an earlier answer> for older history, or neither for the end of the log
// → {agent, sessionId, source: "transcript"|"none", items, next, prev, cut, status (status.go)}. next: where to continue with
// off; prev (first load and older pages only): where older history ends, 0 when there is none; cut: prev > 0.
// queued (Claude Code & Antigravity, not with before): messages still waiting in the input queue (queue.go).
// With a new sessionId (e.g. after /clear) the UI starts over. &only=status → {agent, sessionId, status} without items.
func (h *Handler) HerdrTranscript(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	off, _ := strconv.ParseInt(q.Get("off"), 10, 64)
	before, _ := strconv.ParseInt(q.Get("before"), 10, 64)
	sess, ok := ResolveChatTarget(h.Herdr, q.Get("t"))
	if !ok {
		http.Error(w, "terminal not found", http.StatusNotFound)
		return
	}
	resp := map[string]any{"agent": sess.Agent, "sessionId": sess.SessionID, "source": "none"}
	if sess.Machine != "" {
		writeJSON(w, resp)
		return
	}
	path := TranscriptFile(sess.Agent, sess.SessionID)
	if st := AgentStatusOf(sess.Agent, sess.SessionID, path); st != nil {
		resp["status"] = st
	}
	if path == "" || q.Get("only") == "status" { // only=status: just the status line (Agents → Terminal, Projects)
		writeJSON(w, resp)
		return
	}
	pg, err := ReadTranscriptPage(path, sess.Agent, sess.Cwd, off, before)
	if err != nil {
		writeJSON(w, resp)
		return
	}
	if pg.Items == nil {
		pg.Items = []TranscriptItem{}
	}
	resp["source"], resp["items"], resp["next"], resp["cut"] = "transcript", pg.Items, pg.Next, pg.Prev > 0
	if before <= 0 && (sess.Agent == "claude-code" || sess.Agent == "antigravity") {
		var q []string
		if sess.Agent == "claude-code" {
			q = ClaudeQueue(path)
		} else {
			q = AgyQueue(path)
		}
		if q == nil {
			q = []string{}
		}
		resp["queued"] = q // queue.go
	}
	if pg.Prev >= 0 {
		resp["prev"] = pg.Prev
	}
	writeJSON(w, resp)
}
