package projects

// `pm start` / `messenger start` (and the older `pm-handoff` = start with --handoff): start an agent
// on a pm task from a shell or another agent. A preset (launch_options.go) is the simple choice;
// flags override it for the user's specific asks (this model, that effort).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"messenger/agents"
)

const startUsage = `pm start — start an agent on a pm task (in its repo, in a Messenger terminal)

  pm start <task-id> [preset|harness] [flags]
  pm start --options          presets first, then every harness, model, effort and permission level

Ask the user which preset (one simple choice); go into details only when they ask for them.
No preset = the default (first) preset. A harness (claude, codex, agy) instead of a preset
starts it with its own defaults.

Flags (override the preset):
  --model <id>  --effort <level>  --permissions <level>  --chrome / --no-chrome
  --on <machine>       run on another herdr-core machine (hc machine ls), in its clone of the repo
  --message <text>     extra instructions for this run
  --handoff            pass the previous chats' logs: continue where they stopped
  --note <text|->      handoff note (implies --handoff; - reads stdin)
  --dry-run            print what would start, start nothing
  --json               machine output
`

type startOpts struct {
	id                      int64
	base                    string // preset or harness, "" = default preset
	harness, model, effort  *string
	perm, note, message     string
	machine                 string
	permSet                 bool
	chrome                  *bool
	handoff, asJSON, dryRun bool
	options                 bool
}

func parseStartArgs(args []string, handoff bool) (startOpts, error) {
	o := startOpts{handoff: handoff}
	var pos []string
	str := func(s string) *string { return &s }
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch a {
		case "-h", "--help", "help":
			return o, errHelp
		case "--json":
			o.asJSON = true
			continue
		case "--chrome", "--no-chrome":
			c := a == "--chrome"
			o.chrome = &c
			continue
		case "--handoff":
			o.handoff = true
			continue
		case "--dry-run", "-n":
			o.dryRun = true
			continue
		case "--options", "--presets":
			o.options = true
			continue
		}
		if !strings.HasPrefix(a, "--") {
			pos = append(pos, a)
			continue
		}
		k, v, has := strings.Cut(a[2:], "=")
		switch k {
		case "harness", "preset", "model", "effort", "permissions", "note", "message", "on", "machine":
		default:
			return o, fmt.Errorf("unknown flag --%s (pm start --help)", k)
		}
		if !has {
			if i+1 >= len(args) {
				return o, fmt.Errorf("--%s needs a value", k)
			}
			i++
			v = args[i]
		}
		switch k {
		case "harness":
			o.harness = str(v)
		case "preset":
			o.base = v
		case "model":
			o.model = str(v)
		case "effort":
			o.effort = str(v)
		case "permissions":
			o.perm, o.permSet = v, true
		case "note":
			o.note, o.handoff = v, true
		case "message":
			o.message = v
		case "on", "machine":
			o.machine = v
		}
	}
	if o.options {
		return o, nil
	}
	if len(pos) == 0 || len(pos) > 2 {
		return o, errors.New("usage: pm start <task-id> [preset|harness] [flags]  (pm start --options)")
	}
	id, err := strconv.ParseInt(strings.TrimPrefix(pos[0], "#"), 10, 64)
	if err != nil {
		return o, fmt.Errorf("bad task id %q", pos[0])
	}
	o.id = id
	if len(pos) == 2 {
		if o.base != "" {
			return o, errors.New("give the preset once")
		}
		o.base = pos[1]
	}
	return o, nil
}

var errHelp = errors.New("help")

// resolveLaunch: preset (or harness) + overrides → the settings to start with, and the preset used.
func resolveLaunch(o startOpts, presets []LaunchPreset) (LaunchPreset, string, error) {
	var p LaunchPreset
	used := ""
	switch {
	case o.base != "" && shortHarness(o.base) != "":
		p.Harness = shortHarness(o.base)
	case o.base != "":
		var ok bool
		if p, ok = findPreset(presets, o.base); !ok {
			names := make([]string, len(presets))
			for i, q := range presets {
				names[i] = q.Name
			}
			return p, "", fmt.Errorf("no preset %q (presets: %s; or a harness: claude, codex, agy)", o.base, strings.Join(names, ", "))
		}
		used = p.Name
	case o.harness != nil:
		p.Harness = *o.harness
	case len(presets) > 0:
		p, used = presets[0], presets[0].Name
	default:
		p.Harness = "claude"
	}
	if o.harness != nil && shortHarness(*o.harness) != shortHarness(p.Harness) {
		// another harness: the preset's model and levels don't apply to it
		p, used = LaunchPreset{Harness: *o.harness}, ""
	}
	if o.model != nil {
		p.Model = *o.model
	}
	if o.effort != nil {
		p.Effort = *o.effort
	}
	if o.permSet {
		p.Permissions = o.perm
	}
	if o.chrome != nil {
		p.Chrome = *o.chrome
	}
	p.Name = ""
	if err := p.check(); err != nil {
		return p, "", err
	}
	return p, used, nil
}

// RunStartCLI implements `messenger start` (pm start) and, with handoff=true, `messenger handoff` (pm-handoff).
func RunStartCLI(args []string, handoff bool) error {
	o, err := parseStartArgs(args, handoff)
	if errors.Is(err, errHelp) {
		fmt.Print(startUsage)
		return nil
	}
	if err != nil {
		return err
	}
	presets, stored, err := loadPresets()
	if err != nil {
		return err
	}
	if o.options {
		if o.asJSON {
			st, _ := currentLaunchState()
			return printJSON(st)
		}
		fmt.Print(launchOptionsText(presets, stored))
		return nil
	}
	p, used, err := resolveLaunch(o, presets)
	if err != nil {
		return err
	}
	note := strings.TrimSpace(o.note)
	if note == "-" {
		b, err := io.ReadAll(os.Stdin)
		if err != nil {
			return fmt.Errorf("read stdin: %w", err)
		}
		note = strings.TrimSpace(string(b))
	}
	home := pmHome()
	all, err := loadProjects(home)
	if err != nil {
		return err
	}
	if all.Missing {
		return fmt.Errorf("no projects.db in %s", home)
	}
	var task *pmTask
	for i := range all.Tasks {
		if all.Tasks[i].ID == o.id {
			task = &all.Tasks[i]
		}
	}
	if task == nil {
		return fmt.Errorf("no such task #%d", o.id)
	}
	what := p.Label()
	if used != "" {
		what = used + ": " + what
	}
	if o.handoff {
		what += " · with handoff"
	}
	if o.machine != "" {
		what += " on " + o.machine
	}
	if o.dryRun {
		if o.asJSON {
			return printJSON(map[string]any{"taskId": task.ID, "preset": used, "settings": p, "handoff": o.handoff, "machine": o.machine, "dryRun": true})
		}
		fmt.Printf("Would start %s on #%d (%s)\n", what, task.ID, task.Title)
		return nil
	}
	out, herr, _, err := launchTaskRun(context.Background(), agents.NewHerdr(), home, task, taskRunReq{
		Harness: p.Harness, Model: p.Model, Effort: p.Effort, Permissions: p.Permissions, Chrome: p.Chrome,
		Message: o.message, Handoff: o.handoff, HandoffNote: note, Machine: o.machine,
	})
	if herr != nil {
		return fmt.Errorf("herdr (%s): %s", herr.Code, herr.Message)
	}
	if err != nil {
		return err
	}
	if o.asJSON {
		return printJSON(map[string]any{
			"taskId": task.ID, "preset": used, "settings": p, "handoff": o.handoff, "machine": out.Run.Machine, "cwd": out.Run.Cwd,
			"address": out.Address, "sessionId": out.SessionID, "priorLogs": out.PriorLogs,
		})
	}
	fmt.Printf("Started %s on #%d (%s) in %s, terminal %s", what, task.ID, task.Title, out.Run.Cwd, out.Address)
	if out.SessionID != "" {
		fmt.Printf(" [session: %s]", out.SessionID)
	}
	fmt.Println()
	for _, l := range out.PriorLogs {
		fmt.Printf("  handed off log: %s\n", l)
	}
	return nil
}

func printJSON(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
