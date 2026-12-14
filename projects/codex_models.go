package projects

// Codex's models for the launch pickers and `pm start --options`: read from the list the Codex CLI
// itself keeps up to date (~/.codex/models_cache.json), so a new model appears without a code change.
// When the file is missing or unreadable, the built-in list in launch_options.go stays.

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
)

type codexModel struct {
	Slug       string `json:"slug"`
	Visibility string `json:"visibility"` // "list" = offered in Codex's own /model picker
	Priority   int    `json:"priority"`   // lower = first
	Levels     []struct {
		Effort string `json:"effort"`
	} `json:"supported_reasoning_levels"`
}

func codexModelsFile() string {
	dir := os.Getenv("CODEX_HOME")
	if dir == "" {
		home, _ := os.UserHomeDir()
		dir = filepath.Join(home, ".codex")
	}
	return filepath.Join(dir, "models_cache.json")
}

// withCodexModels fills in the models Codex offers now, newest first, and the efforts each one takes.
// Efforts only grow: a saved preset must stay valid when Codex drops a level.
func withCodexModels(h launchHarness) launchHarness {
	b, err := os.ReadFile(codexModelsFile())
	if err != nil {
		return h
	}
	var cache struct {
		Models []codexModel `json:"models"`
	}
	if json.Unmarshal(b, &cache) != nil {
		return h
	}
	slices.SortStableFunc(cache.Models, func(a, b codexModel) int { return cmp.Compare(a.Priority, b.Priority) })
	var models []string
	byModel := map[string][]string{}
	efforts := slices.Clone(h.Efforts)
	for _, m := range cache.Models {
		if m.Slug == "" || m.Visibility != "list" {
			continue
		}
		models = append(models, m.Slug)
		for _, l := range m.Levels {
			byModel[m.Slug] = append(byModel[m.Slug], l.Effort)
			if !slices.Contains(efforts, l.Effort) {
				efforts = append(efforts, l.Effort)
			}
		}
	}
	if len(models) == 0 {
		return h
	}
	h.Models, h.Efforts, h.ModelEfforts = models, efforts, byModel
	return h
}
