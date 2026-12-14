package projects

// Starting an agent on a pm task: the choices (harnesses, their models, reasoning efforts,
// permission levels) and the user's named presets. The Projects UI reads and saves them via
// GET/POST /api/projects/launch; `pm start` (RunStartCLI) starts a task with them, and
// `pm start --options` lists them for agents: presets first (the simple, top-level choice),
// then the details, used only when the user asks for a specific model, effort, and so on.
// Presets live in $PM_HOME/launch-presets.json (~/projects, beside projects.db); the first one is
// the default. Harness ids here are the UI's short names: claude, codex, agy.

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"messenger/agents"
)

// LaunchPreset is one named set of launch settings.
type LaunchPreset struct {
	Name        string `json:"name"`
	Harness     string `json:"harness"` // claude, codex, agy
	Model       string `json:"model"`   // "" = the harness's default
	Effort      string `json:"effort"`  // "" = the harness's default
	Chrome      bool   `json:"chrome,omitempty"`
	Permissions string `json:"permissions,omitempty"`
}

type launchHarness struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Models  []string `json:"models"`
	Efforts []string `json:"efforts"`
	// ModelEfforts: the efforts each model takes, when known (Codex); other models: Efforts.
	ModelEfforts map[string][]string `json:"modelEfforts,omitempty"`
	Permissions  []string            `json:"permissions"`
	Chrome       bool                `json:"chrome"`
	// DefaultModel: used when a launch leaves the model empty ("" = the harness's own config);
	// <ID>_DEFAULT_MODEL in .env (CODEX_DEFAULT_MODEL) sets it. Read it with defaultModel().
	DefaultModel string `json:"defaultModel,omitempty"`
}

// defaultModel: the harness's DefaultModel, or <ID>_DEFAULT_MODEL from the environment (.env) when set.
func (h launchHarness) defaultModel() string {
	if m := strings.TrimSpace(os.Getenv(strings.ToUpper(h.ID) + "_DEFAULT_MODEL")); m != "" {
		return m
	}
	return h.DefaultModel
}

type launchPermission struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	About string `json:"about"`
}

var (
	launchEfforts = []string{"low", "medium", "high", "xhigh", "max"}
	agyEfforts    = []string{"low", "medium", "high", "xhigh"}
)

func agyModels() []string {
	return []string{
		"gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen",
		"claude-opus-5-5", "claude-sonnet-5-5",
		"gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon",
	}
}

// normalizeAgyModelEffort keeps Antigravity's --model and --effort from conflicting:
// agy accepts base model names (e.g. gemini-4-neon) with --effort, and rejects a suffixed
// model (gemini-4-neon-medium) when --effort differs. Splitting the suffix lets the chosen
// effort win and migrates old suffixed presets/localStorage cleanly.
// Orchestrator models don't support --effort at all.
func normalizeAgyModelEffort(model, effort string) (string, string) {
	model = strings.TrimSpace(model)
	effort = strings.TrimSpace(effort)
	if i := strings.LastIndex(model, "-"); i > 0 && slices.Contains(agyEfforts, model[i+1:]) {
		if effort == "" {
			effort = model[i+1:]
		}
		model = model[:i]
	}
	if strings.HasPrefix(model, "gemini-pro-orchestrator") {
		effort = ""
	}
	return model, effort
}

// launchHarnesses: what each harness offers. Models are suggestions; any model ID works.
// Read it with harnessList(): Codex's models here are only the fallback (codex_models.go).
// Permission ids map to CLI flags in permissionFlags (runs.go).
var launchHarnesses = []launchHarness{
	{ID: "claude", Name: "Claude Code", Chrome: true, Efforts: launchEfforts,
		Models:      []string{"sonnet", "opus", "haiku", "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"},
		Permissions: []string{"plan", "ask", "edits", "auto", "full"}},
	{ID: "codex", Name: "Codex", Efforts: append(slices.Clone(launchEfforts), "ultra"),
		Models:      []string{"gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"},
		Permissions: []string{"plan", "auto", "full"}},
	{ID: "agy", Name: "Antigravity", Efforts: agyEfforts, Models: agyModels(),
		Permissions: []string{"plan", "edits", "auto", "full"}},
}

var launchPermissions = []launchPermission{
	{"plan", "Read-only", "Plan mode / read-only sandbox: no edits"},
	{"ask", "Ask first", "Ask before edits and commands"},
	{"edits", "Accept edits", "Edit files freely, ask for commands"},
	{"auto", "Auto", "Automatic review of risky actions"},
	{"full", "Full access", "No prompts, no sandbox"},
}

// starterPresets: shown until the user saves their own (no launch-presets.json yet).
var starterPresets = []LaunchPreset{
	{Name: "quick", Harness: "claude", Model: "sonnet", Effort: "medium"},
	{Name: "deep", Harness: "claude", Model: "opus", Effort: "high"},
	{Name: "codex-high", Harness: "codex", Effort: "high"},
}

// harnessList: launchHarnesses with the models Codex offers right now.
func harnessList() []launchHarness {
	out := slices.Clone(launchHarnesses)
	for i := range out {
		if out[i].ID == "codex" {
			out[i] = withCodexModels(out[i])
		}
	}
	return out
}

func harnessInfo(id string) (launchHarness, bool) {
	for _, h := range harnessList() {
		if h.ID == id {
			return h, true
		}
	}
	return launchHarness{}, false
}

// shortHarness: claude-code → claude, antigravity → agy (and the short names themselves).
func shortHarness(s string) string {
	switch agents.NormalizeAgent(s) {
	case "claude-code":
		return "claude"
	case "antigravity":
		return "agy"
	case "codex":
		return "codex"
	}
	return ""
}

// check validates a preset (or one-off settings) and normalizes the harness name.
func (p *LaunchPreset) check() error {
	p.Name, p.Model = strings.TrimSpace(p.Name), strings.TrimSpace(p.Model)
	h, ok := harnessInfo(shortHarness(p.Harness))
	if !ok {
		return fmt.Errorf("unknown harness %q (claude, codex, agy)", p.Harness)
	}
	p.Harness = h.ID
	if p.Harness == "agy" {
		p.Model, p.Effort = normalizeAgyModelEffort(p.Model, p.Effort)
	}
	if p.Effort != "" && !slices.Contains(h.Efforts, p.Effort) {
		return fmt.Errorf("effort %q is not available for %s (%s)", p.Effort, h.Name, strings.Join(h.Efforts, ", "))
	}
	if p.Permissions != "" && !slices.Contains(h.Permissions, p.Permissions) {
		return fmt.Errorf("permissions %q are not available for %s (%s)", p.Permissions, h.Name, strings.Join(h.Permissions, ", "))
	}
	p.Chrome = p.Chrome && h.Chrome
	return nil
}

// Label: "Claude Code · opus · high · Auto".
func (p LaunchPreset) Label() string {
	h, _ := harnessInfo(p.Harness)
	s := h.Name
	if p.Chrome {
		s += " + Browser"
	}
	if p.Model != "" {
		s += " · " + p.Model
	} else if m := h.defaultModel(); m != "" {
		s += " · " + m
	} else {
		s += " · default model"
	}
	if p.Effort != "" {
		s += " · " + p.Effort
	}
	for _, l := range launchPermissions {
		if l.ID == p.Permissions {
			s += " · " + l.Name
		}
	}
	return s
}

func presetsFile() string { return filepath.Join(pmHome(), "launch-presets.json") }

// loadPresets returns the saved presets, or the starter ones (stored=false) when none were saved.
func loadPresets() (presets []LaunchPreset, stored bool, err error) {
	b, err := os.ReadFile(presetsFile())
	if errors.Is(err, os.ErrNotExist) {
		return slices.Clone(starterPresets), false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if err := json.Unmarshal(b, &presets); err != nil {
		return nil, true, fmt.Errorf("%s: %w", presetsFile(), err)
	}
	out := presets[:0]
	for _, p := range presets {
		if p.check() == nil && p.Name != "" {
			out = append(out, p)
		}
	}
	return out, true, nil
}

func savePresets(presets []LaunchPreset) error {
	seen := map[string]bool{}
	for i := range presets {
		p := &presets[i]
		if err := p.check(); err != nil {
			return err
		}
		if p.Name == "" {
			return errors.New("a preset needs a name")
		}
		if shortHarness(p.Name) != "" {
			return fmt.Errorf("preset name %q is a harness name; pick another", p.Name)
		}
		if seen[strings.ToLower(p.Name)] {
			return fmt.Errorf("two presets are named %q", p.Name)
		}
		seen[strings.ToLower(p.Name)] = true
	}
	if presets == nil {
		presets = []LaunchPreset{}
	}
	b, _ := json.MarshalIndent(presets, "", "  ")
	tmp := presetsFile() + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, presetsFile())
}

func findPreset(presets []LaunchPreset, name string) (LaunchPreset, bool) {
	for _, p := range presets {
		if strings.EqualFold(p.Name, name) {
			return p, true
		}
	}
	return LaunchPreset{}, false
}

type launchState struct {
	Presets     []LaunchPreset     `json:"presets"`
	Stored      bool               `json:"stored"` // false: starter presets, the user saved none yet
	Harnesses   []launchHarness    `json:"harnesses"`
	Permissions []launchPermission `json:"permissions"`
}

func currentLaunchState() (launchState, error) {
	p, stored, err := loadPresets()
	return launchState{Presets: p, Stored: stored, Harnesses: harnessList(), Permissions: launchPermissions}, err
}

// GetLaunch handles GET /api/projects/launch → {presets, stored, harnesses, permissions}.
func (h *Handler) GetLaunch(w http.ResponseWriter, r *http.Request) {
	st, err := currentLaunchState()
	reply(w, st, err, http.StatusInternalServerError)
}

// PostLaunchPresets handles POST /api/projects/launch/presets {presets}: replace the saved presets (first = default).
func (h *Handler) PostLaunchPresets(w http.ResponseWriter, r *http.Request) {
	if !agents.HerdrCSRF(w, r) {
		return
	}
	var req struct {
		Presets []LaunchPreset `json:"presets"`
	}
	if err := readJSON(r, &req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if err := savePresets(req.Presets); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	st, err := currentLaunchState()
	reply(w, st, err, http.StatusInternalServerError)
}

// launchOptionsText: what `pm start --options` prints, presets first.
func launchOptionsText(presets []LaunchPreset, stored bool) string {
	var b strings.Builder
	b.WriteString("Presets: pm start <task-id> [preset]  (no preset = the first one, marked *)\n")
	if len(presets) == 0 {
		b.WriteString("  (none saved: pm start uses Claude Code with its defaults)\n")
	}
	w := 0
	for _, p := range presets {
		w = max(w, len(p.Name))
	}
	for i, p := range presets {
		mark := " "
		if i == 0 {
			mark = "*"
		}
		fmt.Fprintf(&b, "  %s %-*s  %s\n", mark, w, p.Name, p.Label())
	}
	if !stored {
		b.WriteString("  (starter presets; the user saves their own in Messenger → Projects → launch settings)\n")
	}
	b.WriteString("\nDetails, only when the user asks for something specific (flags override the preset):\n")
	b.WriteString("  --harness claude|codex|agy   (or as the 2nd argument: pm start <id> codex)\n")
	for _, h := range harnessList() {
		def := "the harness's own"
		if m := h.defaultModel(); m != "" {
			def = m
		}
		fmt.Fprintf(&b, "  %s:\n    --model     %s, or any model ID (default: %s)\n", h.Name, compactModels(h.Models), def)
		fmt.Fprintf(&b, "    --effort    %s\n", strings.Join(h.Efforts, ", "))
		fmt.Fprintf(&b, "    --permissions %s\n", strings.Join(h.Permissions, ", "))
	}
	b.WriteString("  Permission levels (default: the harness's own config):\n")
	for _, l := range launchPermissions {
		fmt.Fprintf(&b, "    %-6s %s: %s\n", l.ID, l.Name, l.About)
	}
	b.WriteString("  --chrome / --no-chrome   Claude Code with the user's Chrome browser\n")
	b.WriteString("  --message <text>         extra instructions for this run\n")
	b.WriteString("  --handoff, --note <text|->  also pass the previous chats' logs (+ a note): continue where they stopped\n")
	b.WriteString("  --dry-run                show what would start, start nothing\n")
	return b.String()
}

// compactModels: "gemini-4-neon-{low,medium,high}" instead of one entry per level.
func compactModels(models []string) string {
	var order []string
	levels := map[string][]string{}
	for _, m := range models {
		base, lvl := m, ""
		if i := strings.LastIndex(m, "-"); i > 0 && slices.Contains(launchEfforts, m[i+1:]) {
			base, lvl = m[:i], m[i+1:]
		}
		if _, ok := levels[base]; !ok {
			order = append(order, base)
		}
		if lvl != "" {
			levels[base] = append(levels[base], lvl)
		} else if levels[base] == nil {
			levels[base] = []string{}
		}
	}
	out := make([]string, len(order))
	for i, b := range order {
		switch l := levels[b]; len(l) {
		case 0:
			out[i] = b
		case 1:
			out[i] = b + "-" + l[0]
		default:
			out[i] = b + "-{" + strings.Join(l, ",") + "}"
		}
	}
	return strings.Join(out, ", ")
}
