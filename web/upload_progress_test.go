// Tests for SSE media upload progress reporting and throttling.
package web

import (
	"context"
	"encoding/json"
	"testing"

	"messenger/network"
)

func TestWithUploadProgress(t *testing.T) {
	hub := network.NewHub()
	ch, unsub := hub.Subscribe()
	defer unsub()

	s := &Server{Hub: hub}
	ctx, done := s.withUploadProgress(context.Background(), "tg1:42", "pending-media-1", 1000)

	fn := network.UploadProgressFrom(ctx)
	if fn == nil {
		t.Fatal("expected upload progress callback in context")
	}

	// Simulate rapid chunk reports; only the first and the completion (1000/1000) should emit immediately.
	fn(250, 1000)
	fn(500, 1000) // throttled
	fn(1000, 1000)
	done("999")

	type evData struct {
		UploadID string `json:"uploadId"`
		ChatID   string `json:"chatId"`
		Stage    string `json:"stage"`
		Uploaded int64  `json:"uploaded"`
		Total    int64  `json:"total"`
		MsgID    string `json:"msgId"`
	}
	type envelope struct {
		Type string `json:"type"`
		Data evData `json:"data"`
	}

	var got []evData
	for len(ch) > 0 {
		raw := <-ch
		var env envelope
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if env.Type != "upload" {
			t.Fatalf("unexpected event type %q", env.Type)
		}
		got = append(got, env.Data)
	}

	// Expected sequence: initial network(0), network(250), finalizing(1000), done(1000, msgId=999).
	if len(got) != 4 {
		t.Fatalf("got %d events (%+v), want 4", len(got), got)
	}
	if got[0].Stage != "network" || got[0].Uploaded != 0 {
		t.Fatalf("event 0 = %+v, want network 0", got[0])
	}
	if got[1].Stage != "network" || got[1].Uploaded != 250 {
		t.Fatalf("event 1 = %+v, want network 250", got[1])
	}
	if got[2].Stage != "finalizing" || got[2].Uploaded != 1000 {
		t.Fatalf("event 2 = %+v, want finalizing 1000", got[2])
	}
	if got[3].Stage != "done" || got[3].MsgID != "999" {
		t.Fatalf("event 3 = %+v, want done msgId=999", got[3])
	}
}
