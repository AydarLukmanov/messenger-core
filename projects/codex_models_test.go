package projects

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestCodexModelsFromCache(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CODEX_HOME", dir)
	h, _ := harnessInfo("codex")
	if !slices.Contains(h.Models, "gpt-6.3-astra") || h.ModelEfforts != nil {
		t.Errorf("no cache: want the built-in list, got %+v", h)
	}
	file := filepath.Join(dir, "models_cache.json")
	os.WriteFile(file, []byte(`{"models":[
		{"slug":"old","visibility":"list","priority":9,"supported_reasoning_levels":[{"effort":"low"}]},
		{"slug":"secret","visibility":"hide","priority":2},
		{"slug":"new","visibility":"list","priority":1,"supported_reasoning_levels":[{"effort":"low"},{"effort":"forever"}]}]}`), 0o600)
	h, _ = harnessInfo("codex")
	if !slices.Equal(h.Models, []string{"new", "old"}) || !slices.Equal(h.ModelEfforts["new"], []string{"low", "forever"}) {
		t.Errorf("cache: got %+v", h)
	}
	if !slices.Contains(h.Efforts, "ultra") || !slices.Contains(h.Efforts, "forever") {
		t.Errorf("efforts: %v", h.Efforts)
	}
	if _, err := taskAgentLine("codex", "", "", "new", "forever", "", "hi", false); err != nil {
		t.Error(err)
	}
	if _, err := taskAgentLine("claude-code", "", "", "opus", "forever", "", "hi", false); err == nil {
		t.Error("codex-only effort accepted for claude")
	}
	os.WriteFile(file, []byte("{broken"), 0o600)
	if h, _ = harnessInfo("codex"); !slices.Contains(h.Models, "gpt-6.3-astra") {
		t.Errorf("broken cache: %v", h.Models)
	}
}
