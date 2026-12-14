package projects

import "testing"

func TestNormOrigin(t *testing.T) {
	want := "github.com/example/app"
	for _, u := range []string{"git@github.com:example/app.git", "https://github.com/example/app", "ssh://git@github.com/example/app.git", "https://GitHub.com/example/app/"} {
		if got := normOrigin(u); got != want {
			t.Errorf("normOrigin(%q) = %q, want %q", u, got, want)
		}
	}
}

func TestTaskAgentLineRemoteHasNoAddDir(t *testing.T) {
	line, err := taskAgentLine("codex", "", "", "", "", "", "hi", false)
	if err != nil || line != "codex -- hi" {
		t.Fatalf("got %q %v", line, err)
	}
}
