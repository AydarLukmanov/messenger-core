package projects

// Task runs on another herdr-core machine (one added with `hc machine add`): the task's repo is
// found there by its git origin (local paths mean nothing on that machine), and the agent's brief
// says where it runs and that pm / msg live on the user's Mac, so it reports its result in the chat.

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"messenger/agents"
)

// runPlace is where a task run happens: on this Mac (Machine "") or on a herdr-core machine.
type runPlace struct {
	Machine string
	Cwd     string // working directory on that machine
	Note    string // for remote runs: how the folder was chosen, said in the brief when the repo wasn't found
}

// normOrigin makes git@host:a/b.git, ssh://git@host/a/b and https://host/a/b comparable: host/a/b.
func normOrigin(u string) string {
	u = strings.ToLower(strings.TrimSpace(u))
	u = strings.TrimSuffix(strings.TrimSuffix(u, "/"), ".git")
	if i := strings.Index(u, "://"); i >= 0 {
		u = u[i+3:]
	} else if at, colon := strings.Index(u, "@"), strings.Index(u, ":"); colon > 0 && (at < 0 || at < colon) {
		u = u[:colon] + "/" + u[colon+1:]
	}
	if i := strings.Index(u, "@"); i >= 0 && i < strings.Index(u+"/", "/") {
		u = u[i+1:]
	}
	return u
}

func gitOrigin(dir string) string {
	out, err := exec.Command("git", "-C", dir, "remote", "get-url", "origin").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// machineExec runs a shell line on a herdr-core machine and returns what it printed.
func machineExec(herdr *agents.Herdr, machine, line string) (string, error) {
	res := herdr.Call("machine.exec", map[string]any{"on": machine, "line": line, "timeout": 20})
	if res.Error != nil {
		return "", res.Error
	}
	var out struct {
		Code   int    `json:"code"`
		Stdout string `json:"stdout"`
		Stderr string `json:"stderr"`
	}
	if err := json.Unmarshal(res.Result, &out); err != nil {
		return "", err
	}
	b, _ := base64.StdEncoding.DecodeString(out.Stdout)
	if out.Code != 0 {
		e, _ := base64.StdEncoding.DecodeString(out.Stderr)
		return string(b), fmt.Errorf("exit %d: %s", out.Code, strings.TrimSpace(string(e)))
	}
	return string(b), nil
}

// remoteRepoScan lists the git repos one or two levels under the machine's home ("dir<TAB>origin"), and the home itself.
const remoteRepoScan = `echo "HOME	$HOME"; for d in "$HOME"/*/.git "$HOME"/*/*/.git; do [ -e "$d" ] || continue; r=${d%/.git}; printf '%s\t%s\n' "$r" "$(git -C "$r" remote get-url origin 2>/dev/null)"; done`

// checkMachine: the machine is known to herdr-core and connected.
func checkMachine(herdr *agents.Herdr, machine string) error {
	res := herdr.Call("machine.list", nil)
	if res.Error != nil {
		return res.Error
	}
	var l struct {
		Machines []struct {
			Name  string `json:"name"`
			State string `json:"state"`
		} `json:"machines"`
	}
	_ = json.Unmarshal(res.Result, &l)
	for _, m := range l.Machines {
		if m.Name == machine {
			if m.State != "connected" {
				return fmt.Errorf("machine %s is %s", machine, m.State)
			}
			return nil
		}
	}
	return fmt.Errorf("no machine %q in herdr-core (hc machine ls)", machine)
}

// placeRun decides where a run of the task happens. On another machine the folder is the clone of
// the task's repo there (same git origin; the same folder name wins among several), else that machine's home.
func placeRun(herdr *agents.Herdr, home string, task *pmTask, machine string) (runPlace, error) {
	machine = strings.TrimSpace(machine)
	if machine == "" || machine == "local" {
		cwd := task.RepoAbs
		if cwd == "" {
			cwd = home
		}
		return runPlace{Cwd: cwd}, nil
	}
	if err := checkMachine(herdr, machine); err != nil {
		return runPlace{}, err
	}
	out, err := machineExec(herdr, machine, remoteRepoScan)
	if err != nil {
		return runPlace{}, fmt.Errorf("look for the repo on %s: %w", machine, err)
	}
	p := runPlace{Machine: machine}
	want, base := "", ""
	if task.RepoAbs != "" {
		want, base = normOrigin(gitOrigin(task.RepoAbs)), filepath.Base(task.RepoAbs)
	}
	for _, ln := range strings.Split(out, "\n") {
		dir, origin, ok := strings.Cut(ln, "\t")
		if !ok {
			continue
		}
		if dir == "HOME" {
			if p.Cwd == "" {
				p.Cwd = origin
			}
			continue
		}
		if want != "" && normOrigin(origin) == want && (p.Note != "found" || filepath.Base(dir) == base) {
			p.Cwd, p.Note = dir, "found"
		}
	}
	if p.Cwd == "" {
		return p, errors.New("could not read the home folder on " + machine)
	}
	switch {
	case p.Note == "found":
		p.Note = ""
	case task.RepoAbs == "":
		p.Note = ""
	case want == "":
		p.Note = fmt.Sprintf("This task's repo is %s on the user's Mac (no git origin), so it can't be found here; you start in the home folder.", task.RepoAbs)
	default:
		p.Note = fmt.Sprintf("This task's repo (%s) isn't cloned on this machine; you start in the home folder. Clone it if the work needs it.", gitOrigin(task.RepoAbs))
	}
	return p, nil
}

// remoteHowTo replaces the pm / msg how-to in the brief of a run on another machine.
func remoteHowTo(id, machine, note string) string {
	s := "## Where you run\nYou run on the machine " + machine + ", not on the user's Mac. `pm` and `msg` (tasks and messages) live on the Mac and are not available here; local Mac paths in this brief don't exist here."
	if note != "" {
		s += "\n" + note
	}
	return s + "\n\n## How to work\n- First read this repo's agent instructions (CLAUDE.md or AGENTS.md) and follow them; open other files only when needed.\n- Act on your own; ask the user only for decisions that are theirs.\n- To show something visually, put a ```html or ```svg block in your reply: Messenger renders it live (sandboxed).\n- When the task is finished, or you stop before the end, end your last reply with a `## Result for task #" + id + "` section: what changed, proof (commands run, output, paths, commits) and what's next. The user records it on the task."
}
