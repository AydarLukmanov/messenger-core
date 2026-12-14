package agents

// Agents → Chat: messages waiting in the agent's input queue (typed while it was busy), so the chat can show
// them before the agent takes them. Claude Code logs its queue as {"type":"queue-operation"} lines
// (enqueue <content> / dequeue / remove <content> / popAll) in the session log; replaying the ones near the
// end of the log gives what is still waiting. Antigravity writes queued messages to
// brain/<session>/.system_generated/messages/<id>.json with a marker in messages/undelivered/ until the
// agent consumes or cancels them. Codex doesn't log its queue: for it the UI shows what it sent itself until
// the message turns up in the conversation (AgentChat.tsx).

import (
	"bytes"
	"cmp"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"google.golang.org/protobuf/encoding/protowire"
)

// queueTail: how much of the log's end is replayed (a queued message waits for one turn, which is rarely
// more than this even with screenshots in it).
const queueTail = 4 << 20

type queueCacheEntry struct {
	size  int64
	items []string
}

var queueCache sync.Map // path → queueCacheEntry

// ClaudeQueue: the messages still waiting in a Claude Code session's queue, oldest first.
func ClaudeQueue(path string) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil
	}
	size := st.Size()
	if c, ok := queueCache.Load(path); ok && c.(queueCacheEntry).size == size {
		return c.(queueCacheEntry).items
	}
	start := max(size-queueTail, 0)
	buf := make([]byte, size-start)
	if _, err := f.ReadAt(buf, start); err != nil && err != io.EOF {
		return nil
	}
	if start > 0 { // skip the partial first line
		if i := bytes.IndexByte(buf, '\n'); i >= 0 {
			buf = buf[i+1:]
		}
	}
	q := replayQueue(buf)
	queueCache.Store(path, queueCacheEntry{size, q})
	return q
}

func replayQueue(buf []byte) []string {
	var q []string
	marker := []byte(`"type":"queue-operation"`)
	for len(buf) > 0 {
		l := buf
		if i := bytes.IndexByte(buf, '\n'); i >= 0 {
			l, buf = buf[:i], buf[i+1:]
		} else {
			buf = nil
		}
		if !bytes.Contains(l[:min(len(l), 64)], marker) {
			continue
		}
		var op struct {
			Operation string `json:"operation"`
			Content   string `json:"content"`
		}
		if json.Unmarshal(l, &op) != nil {
			continue
		}
		switch op.Operation {
		case "enqueue":
			q = append(q, op.Content)
		case "dequeue":
			if len(q) > 0 {
				q = q[1:]
			}
		case "remove":
			for i, s := range q {
				if s == op.Content {
					q = append(q[:i:i], q[i+1:]...)
					break
				}
			}
		case "popAll":
			q = nil
		}
	}
	return q
}

// AgyQueue: user messages still waiting in an Antigravity session's queue, oldest first.
// transcriptPath is .../brain/<session>/.system_generated/logs/transcript[_full].jsonl;
// queued messages live beside logs/ in messages/undelivered/ + messages/<id>.json.
func AgyQueue(transcriptPath string) []string {
	if transcriptPath == "" {
		return nil
	}
	msgDir := filepath.Join(filepath.Dir(filepath.Dir(transcriptPath)), "messages")
	entries, err := os.ReadDir(filepath.Join(msgDir, "undelivered"))
	if err != nil || len(entries) == 0 {
		return nil
	}
	type item struct {
		ts, id, text string
	}
	var items []item
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || strings.HasPrefix(name, ".") {
			continue
		}
		id := strings.TrimSuffix(name, ".json")
		raw, err := os.ReadFile(filepath.Join(msgDir, id+".json"))
		if err != nil {
			continue
		}
		var m struct {
			Sender       string `json:"sender"`
			Timestamp    string `json:"timestamp"`
			HideFromUser bool   `json:"hideFromUser"`
			Content      string `json:"content"`
			StepPayload  []byte `json:"stepPayload"`
		}
		if json.Unmarshal(raw, &m) != nil || m.Sender != "user" || m.HideFromUser {
			continue
		}
		text := agyStepUserText(m.StepPayload)
		if text == "" {
			text = strings.TrimSpace(m.Content)
		}
		if text == "" {
			continue
		}
		items = append(items, item{ts: m.Timestamp, id: id, text: text})
	}
	if len(items) == 0 {
		return nil
	}
	slices.SortFunc(items, func(a, b item) int {
		if c := cmp.Compare(a.ts, b.ts); c != 0 {
			return c
		}
		return cmp.Compare(a.id, b.id)
	})
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.text
	}
	return out
}

// agyStepUserText extracts the user's text from a protobuf-encoded CortexTrajectoryStep
// (field 19 = user_input: field 2 = user_response, or fallback field 3 = items[].text (field 1)).
func agyStepUserText(b []byte) string {
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return ""
		}
		b = b[n:]
		if num == 19 && typ == protowire.BytesType {
			v, n := protowire.ConsumeBytes(b)
			if n < 0 {
				return ""
			}
			return agyUserInputText(v)
		}
		n = protowire.ConsumeFieldValue(num, typ, b)
		if n < 0 {
			return ""
		}
		b = b[n:]
	}
	return ""
}

func agyUserInputText(b []byte) string {
	var parts []string
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if typ == protowire.BytesType {
			v, n := protowire.ConsumeBytes(b)
			if n < 0 {
				break
			}
			b = b[n:]
			switch num {
			case 2: // user_response
				if s := strings.TrimSpace(string(v)); s != "" {
					return s
				}
			case 3: // items (TextOrScopeItem: field 1 = text)
				if s := agyItemText(v); s != "" {
					parts = append(parts, s)
				}
			}
			continue
		}
		n = protowire.ConsumeFieldValue(num, typ, b)
		if n < 0 {
			break
		}
		b = b[n:]
	}
	return strings.TrimSpace(strings.Join(parts, ""))
}

func agyItemText(b []byte) string {
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return ""
		}
		b = b[n:]
		if num == 1 && typ == protowire.BytesType {
			v, n := protowire.ConsumeBytes(b)
			if n < 0 {
				return ""
			}
			return string(v)
		}
		n = protowire.ConsumeFieldValue(num, typ, b)
		if n < 0 {
			return ""
		}
		b = b[n:]
	}
	return ""
}
