package agents

import "testing"

func TestAgySessionOf(t *testing.T) {
	const a, b = "6e3f0277-68e5-48c1-9c1c-4403c446de9e", "81964b33-0365-4a60-b2f9-23efff648578"
	old := "n/h/brain/" + a + "\nn/h/brain/" + a + "/scratch\n"
	for _, c := range []struct {
		lsof, id string
		known    bool
	}{
		{old + "n/h/presence\nn/h/presence/" + b + ".lock\nn/h/brain/" + b + "\n", b, true}, // after /clear
		{old, a, true},
		{old + "n/h/brain/" + b + "\n", "", true}, // two and no lock: not a guess
		{"n/h/log\n", "", false},
	} {
		if id, known := agySessionOf(c.lsof); id != c.id || known != c.known {
			t.Errorf("%q: got %q %v", c.lsof, id, known)
		}
	}
}

func TestMatchCodexThread(t *testing.T) {
	ths := []codexThread{
		{"mango", "Reply with mango", "Reply with mango please", 5000},
		{"ok", "Reply with ok", "say ok now", 1000},
		{"dup1", "Same name", "first message one", 1000},
		{"dup2", "Same name", "first message two", 90000},
		{"new", "You are working on task #170 of project seo", "You are working on task #170 of project seo", 1000},
		{"pipe", "a | b", "pipes", 1000},
	}
	for _, c := range []struct {
		title  string
		argv   []string
		status int64
		id     string
		known  bool
	}{
		{"⠸ Reply with mango | projects", nil, 0, "mango", true},
		{"Reply with ok | projects", []string{"codex", "--", "Reply with mango please"}, 0, "ok", true}, // after /new
		{"⠏ projects", []string{"codex", "resume", "ok"}, 0, "", true},                                  // a new, empty chat
		{"[ ! ] Action Required | Reply with ok | projects", nil, 0, "ok", true},
		{"⠹ You are working on task #170 of… | projects", nil, 0, "new", true},
		{"a | b | projects", nil, 0, "pipe", true},
		{"Same name | projects", []string{"codex", "first message one"}, 90000, "dup2", true}, // after /new
		{"Same name | projects", []string{"codex", "resume", "dup1"}, 90000, "dup2", true},    // resumed, then /new
		{"Same name | projects", nil, 90004, "dup2", true},
		{"Same name | projects", nil, 50000, "", true},
		{"Unknown chat | projects", nil, 1000, "", true},
		{"", nil, 0, "", false},
	} {
		if id, known := matchCodexThread(ths, c.title, c.argv, c.status, 0); id != c.id || known != c.known {
			t.Errorf("%q: got %q %v, want %q %v", c.title, id, known, c.id, c.known)
		}
	}
	// alone changed since the terminal started, even in mid-turn; a just resumed chat has not changed yet
	if id, _ := matchCodexThread(ths, "Same name | projects", nil, 50000, 40000); id != "dup2" {
		t.Errorf("alive: %q", id)
	}
	if id, _ := matchCodexThread(ths, "Same name | projects", []string{"codex", "resume", "dup1"}, 0, 200000); id != "dup1" {
		t.Errorf("resumed: %q", id)
	}
}
