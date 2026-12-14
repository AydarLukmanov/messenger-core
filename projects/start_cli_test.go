package projects

import "testing"

func TestResolveLaunch(t *testing.T) {
	presets := []LaunchPreset{
		{Name: "deep", Harness: "claude", Model: "opus", Effort: "high", Chrome: true},
		{Name: "gpt", Harness: "codex", Effort: "ultra"},
	}
	cases := []struct {
		args    []string
		want    LaunchPreset
		used    string
		wantErr bool
	}{
		{args: []string{"1"}, want: LaunchPreset{Harness: "claude", Model: "opus", Effort: "high", Chrome: true}, used: "deep"},
		{args: []string{"1", "GPT"}, want: LaunchPreset{Harness: "codex", Effort: "ultra"}, used: "gpt"},
		{args: []string{"1", "codex"}, want: LaunchPreset{Harness: "codex"}},
		{args: []string{"#1", "deep", "--effort", "max", "--no-chrome", "--model=sonnet"}, want: LaunchPreset{Harness: "claude", Model: "sonnet", Effort: "max"}, used: "deep"},
		{args: []string{"1", "deep", "--harness", "agy"}, want: LaunchPreset{Harness: "agy"}},
		{args: []string{"1", "antigravity", "--permissions", "edits"}, want: LaunchPreset{Harness: "agy", Permissions: "edits"}},
		{args: []string{"1", "--harness", "claude-code"}, want: LaunchPreset{Harness: "claude"}},
		{args: []string{"1", "deep", "--effort", "ultra"}, wantErr: true},
		{args: []string{"1", "nope"}, wantErr: true},
	}
	for _, c := range cases {
		o, err := parseStartArgs(c.args, false)
		if err != nil {
			t.Fatalf("%v: %v", c.args, err)
		}
		got, used, err := resolveLaunch(o, presets)
		if (err != nil) != c.wantErr {
			t.Fatalf("%v: err %v", c.args, err)
		}
		if !c.wantErr && (got != c.want || used != c.used) {
			t.Errorf("%v: got %+v (%q), want %+v (%q)", c.args, got, used, c.want, c.used)
		}
	}
	if p, used, _ := resolveLaunch(startOpts{}, nil); p.Harness != "claude" || used != "" {
		t.Errorf("no presets: %+v", p)
	}
}

func TestSavePresetsRejects(t *testing.T) {
	t.Setenv("PM_HOME", t.TempDir())
	if err := savePresets([]LaunchPreset{{Name: "codex", Harness: "claude"}}); err == nil {
		t.Error("harness name accepted as preset name")
	}
	if err := savePresets([]LaunchPreset{{Name: "a", Harness: "claude"}, {Name: "A", Harness: "codex"}}); err == nil {
		t.Error("duplicate names accepted")
	}
	if _, stored, _ := loadPresets(); stored {
		t.Error("nothing should be stored")
	}
	if err := savePresets([]LaunchPreset{{Name: "x", Harness: "antigravity", Chrome: true}}); err != nil {
		t.Fatal(err)
	}
	p, stored, err := loadPresets()
	if err != nil || !stored || len(p) != 1 || p[0].Harness != "agy" || p[0].Chrome {
		t.Errorf("load: %+v %v %v", p, stored, err)
	}
}

func TestAgyModelEffortNormalization(t *testing.T) {
	cases := []struct {
		model, effort string
		want          []string
		notWant       []string
		wantErr       bool
	}{
		{model: "gemini-4-neon", effort: "high", want: []string{"--effort high", "--model gemini-4-neon"}},
		{model: "gemini-4-neon-medium", effort: "high", want: []string{"--effort high", "--model gemini-4-neon"}, notWant: []string{"gemini-4-neon-medium"}},
		{model: "gemini-4-neon-low", effort: "", want: []string{"--effort low", "--model gemini-4-neon"}, notWant: []string{"gemini-4-neon-low"}},
		{model: "", effort: "xhigh", want: []string{"--effort xhigh"}, notWant: []string{"--model"}},
		{model: "gemini-pro-orchestrator-neon", effort: "high", want: []string{"--model gemini-pro-orchestrator-neon"}, notWant: []string{"--effort"}},
		{model: "gemini-4-neon", effort: "max", wantErr: true},
	}
	for _, c := range cases {
		line, err := taskAgentLine("antigravity", "", "", c.model, c.effort, "", "hi", false)
		if (err != nil) != c.wantErr {
			t.Fatalf("(%q, %q): err=%v wantErr=%v", c.model, c.effort, err, c.wantErr)
		}
		if c.wantErr {
			continue
		}
		for _, w := range c.want {
			if !contains(line, w) {
				t.Errorf("(%q, %q): line %q missing %q", c.model, c.effort, line, w)
			}
		}
		for _, nw := range c.notWant {
			if contains(line, nw) {
				t.Errorf("(%q, %q): line %q should not contain %q", c.model, c.effort, line, nw)
			}
		}
	}

	// Legacy suffixed presets normalize cleanly on check().
	p := LaunchPreset{Name: "neon-low", Harness: "agy", Model: "gemini-4-neon-low", Effort: ""}
	if err := p.check(); err != nil {
		t.Fatal(err)
	}
	if p.Model != "gemini-4-neon" || p.Effort != "low" {
		t.Errorf("legacy preset normalized to %+v, want gemini-4-neon / low", p)
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
