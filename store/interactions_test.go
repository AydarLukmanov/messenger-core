// Tests for the recent-places read model over the interaction log, including its speed on a large log.
package store

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestPlaces(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "app.db"))
	if err != nil {
		t.Fatal(err)
	}
	add := func(ts int64, origin, kind, chat string, status int, data map[string]any) {
		t.Helper()
		if err := st.AppendInteraction(&Interaction{TS: ts, Origin: origin, Kind: kind, ChatID: chat, Status: status, Data: data}); err != nil {
			t.Fatal(err)
		}
	}
	add(1, "ui", "nav.chats", "tg:1", 0, map[string]any{"path": "/chat/tg:1", "title": "Old name"})
	add(2, "ui", "nav.chats", "tg:1", 0, map[string]any{"path": "/chat/tg:1", "title": "New name"})
	add(3, "cmd", "message.send", "tg:1", 200, nil)
	add(4, "cmd", "message.send", "tg:2", 500, nil) // failed: not a place
	add(5, "cmd", "agent.run", "", 200, map[string]any{"path": "/agents/t1", "terminal": "t1"})
	add(6, "ui", "nav.agents", "", 0, map[string]any{"path": "/agents/t2", "agent": "claude-code", "sessionId": "abc"})
	add(7, "ui", "nav.activity", "", 0, map[string]any{"path": "/activity"}) // the view itself is hidden
	add(8, "cmd", "projects/tasks", "", 200, map[string]any{"x": "no path"})

	add(9, "cmd", "projects/tasks/{id}/run", "404", 200, nil) // older entries: a task id, not a chat

	got, err := st.Places(0, 10)
	if err != nil {
		t.Fatal(err)
	}
	want := []Place{
		{Path: "/agents/session/claude-code/abc", Kind: "agents", Agent: "claude-code", SessionID: "abc", Last: 6, Visits: 1},
		{Path: "/agents/t1", Kind: "agents", Title: "Agent t1", Terminal: "t1", Last: 5, Actions: 1},
		{Path: "/chat/tg:1", Kind: "chats", Title: "New name", ChatID: "tg:1", Last: 3, Visits: 2, Actions: 1},
	}
	if fmt.Sprintf("%+v", got) != fmt.Sprintf("%+v", want) {
		t.Fatalf("places:\n got %+v\nwant %+v", got, want)
	}
}

// The log only grows: listing places must stay linear (it once took 42 s at 18k entries and blocked the whole app).
func TestPlacesLargeLog(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "app.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 50000)
		INSERT INTO interactions(ts, origin, kind, data) SELECT i, 'ui', 'nav.chats', '{"path":"/chat/' || (i % 1000) || '","title":"t"}' FROM n`); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	got, err := st.Places(0, 24)
	if err != nil || len(got) != 24 || got[0].Visits != 50 {
		t.Fatalf("places: %d, %v", len(got), err)
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("Places took %v on 50k entries", d)
	} else {
		t.Logf("50k entries: %v", d)
	}
}

func TestInteractionsTaskID(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "app.db"))
	if err != nil {
		t.Fatal(err)
	}
	_ = st.AppendInteraction(&Interaction{TS: 1, Origin: "cmd", Kind: "projects/tasks/{id}/run", ChatID: "404", Status: 200})
	got, err := st.Interactions(InteractionQuery{})
	if err != nil || len(got) != 1 || got[0].ChatID != "" || got[0].Data["ref"] != "404" {
		t.Fatalf("got %+v, %v", got, err)
	}
}
