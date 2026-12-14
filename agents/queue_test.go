package agents

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"
)

func TestReplayQueue(t *testing.T) {
	log := `{"type":"user","message":{}}
{"type":"queue-operation","operation":"enqueue","content":"a"}
{"type":"queue-operation","operation":"enqueue","content":"b"}
{"type":"queue-operation","operation":"enqueue","content":"c"}
{"type":"queue-operation","operation":"dequeue"}
{"type":"queue-operation","operation":"remove","content":"c","reason":"absorbed_mid_turn"}
{"type":"queue-operation","operation":"enqueue","content":"d"}
`
	if got := replayQueue([]byte(log)); !reflect.DeepEqual(got, []string{"b", "d"}) {
		t.Fatalf("got %q", got)
	}
	if got := replayQueue([]byte(log + `{"type":"queue-operation","operation":"popAll"}` + "\n")); len(got) != 0 {
		t.Fatalf("popAll: got %q", got)
	}
}

func makeAgyStepPayload(userResp string, items ...string) string {
	var ui []byte
	if userResp != "" {
		ui = protowire.AppendTag(ui, 2, protowire.BytesType)
		ui = protowire.AppendString(ui, userResp)
	}
	for _, it := range items {
		var item []byte
		item = protowire.AppendTag(item, 1, protowire.BytesType)
		item = protowire.AppendString(item, it)
		ui = protowire.AppendTag(ui, 3, protowire.BytesType)
		ui = protowire.AppendBytes(ui, item)
	}
	var step []byte
	step = protowire.AppendTag(step, 1, protowire.VarintType)
	step = protowire.AppendVarint(step, 14) // USER_INPUT
	step = protowire.AppendTag(step, 19, protowire.BytesType)
	step = protowire.AppendBytes(step, ui)
	return base64.StdEncoding.EncodeToString(step)
}

func TestAgyQueue(t *testing.T) {
	sysDir := filepath.Join(t.TempDir(), ".system_generated")
	logPath := filepath.Join(sysDir, "logs", "transcript_full.jsonl")
	msgDir := filepath.Join(sysDir, "messages")
	undelivDir := filepath.Join(msgDir, "undelivered")
	if err := os.MkdirAll(undelivDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeMsg := func(id string, body map[string]any, markerName string) {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(msgDir, id+".json"), b, 0o644); err != nil {
			t.Fatal(err)
		}
		if markerName != "" {
			if err := os.WriteFile(filepath.Join(undelivDir, markerName), nil, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}

	// Empty undelivered dir → nil
	if got := AgyQueue(logPath); len(got) != 0 {
		t.Fatalf("empty: got %q", got)
	}

	// Older user message (marker without .json)
	writeMsg("m1", map[string]any{
		"id":          "m1",
		"sender":      "user",
		"timestamp":   "2026-11-27T10:00:01.000Z",
		"stepPayload": makeAgyStepPayload("first queued"),
	}, "m1")
	// Newer user message with items-only fallback (marker with .json)
	writeMsg("m2", map[string]any{
		"id":          "m2",
		"sender":      "user",
		"timestamp":   "2026-11-27T10:00:05.000Z",
		"stepPayload": makeAgyStepPayload("", "second ", "queued"),
	}, "m2.json")
	// Third user message using plain content fallback
	writeMsg("m3", map[string]any{
		"id":        "m3",
		"sender":    "user",
		"timestamp": "2026-11-27T10:00:10.000Z",
		"content":   "third plain",
	}, "m3")
	// Already delivered (no undelivered marker) → ignored
	writeMsg("m-done", map[string]any{
		"id":          "m-done",
		"sender":      "user",
		"timestamp":   "2026-11-27T09:59:00.000Z",
		"stepPayload": makeAgyStepPayload("already delivered"),
	}, "")
	// Background task notification (sender != "user") → ignored
	writeMsg("m-task", map[string]any{
		"id":        "m-task",
		"sender":    "conv/task-1",
		"timestamp": "2026-11-27T10:00:02.000Z",
		"content":   "task done",
	}, "m-task")
	// Hidden user message → ignored
	writeMsg("m-hidden", map[string]any{
		"id":           "m-hidden",
		"sender":       "user",
		"hideFromUser": true,
		"timestamp":    "2026-11-27T10:00:03.000Z",
		"content":      "hidden",
	}, "m-hidden")
	// Corrupted JSON file → skipped gracefully
	_ = os.WriteFile(filepath.Join(msgDir, "m-bad.json"), []byte("{bad"), 0o644)
	_ = os.WriteFile(filepath.Join(undelivDir, "m-bad"), nil, 0o644)

	want := []string{"first queued", "second queued", "third plain"}
	if got := AgyQueue(logPath); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}
