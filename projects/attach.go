// Attach a running agent to a task (Agents → ⋯ → Attach to task…, Projects → Unsorted): an agent
// started outside a task (from a message, a plain new terminal) is recorded as a run on an existing
// task or on a new one (pm add + pm run), and its terminal gets the task's labels so Projects shows it
// live under that task. A new task without a project goes to the "unsorted" project, created on first use.
//
// POST /api/projects/attach {terminal, task?} | {terminal, project?, title, body?} → {id, project}
package projects

import (
	"context"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"

	"messenger/agents"
)

// UnsortedProject holds tasks made for agent runs that belong to no project yet.
const UnsortedProject = "unsorted"

type attachReq struct {
	Terminal string `json:"terminal"`
	Task     int64  `json:"task,omitempty"`
	Project  string `json:"project,omitempty"`
	Title    string `json:"title,omitempty"`
	Body     string `json:"body,omitempty"`
}

// ensureUnsorted creates the "unsorted" project when it doesn't exist yet.
func ensureUnsorted(ctx context.Context, home string, all *pmAll) error {
	for _, p := range all.Projects {
		if p.Name == UnsortedProject {
			return nil
		}
	}
	_, err := pmExec(ctx, home, "project", UnsortedProject, "--about",
		"Agent runs and tasks that belong to no project yet: move them with pm set <id> project <name>.")
	return err
}

// attachTerminal records the agent in terminal as a run on a task (an existing one, or a new one) and
// labels the terminal with the task. Returns the task id and project.
func (h *Handler) attachTerminal(ctx context.Context, home string, req attachReq) (int64, string, int, error) {
	if h.Herdr == nil {
		return 0, "", http.StatusServiceUnavailable, errors.New("herdr-core is not available")
	}
	req.Terminal = strings.TrimSpace(req.Terminal)
	if req.Terminal == "" {
		return 0, "", http.StatusBadRequest, errors.New("terminal is required")
	}
	sess, ok := h.Herdr.ResolveTerminal(req.Terminal)
	if !ok {
		return 0, "", http.StatusNotFound, errors.New("no such terminal")
	}
	if sess.Agent == "" {
		return 0, "", http.StatusBadRequest, errors.New("no agent runs in this terminal")
	}
	all, err := loadProjects(home)
	if err != nil {
		return 0, "", http.StatusInternalServerError, err
	}
	id, project := req.Task, ""
	if id > 0 {
		for _, t := range all.Tasks {
			if t.ID == id {
				project = t.Project
			}
		}
		if project == "" {
			return 0, "", http.StatusNotFound, errors.New("no such task")
		}
	} else {
		project = strings.TrimSpace(req.Project)
		title := strings.TrimSpace(req.Title)
		if title == "" {
			title = strings.TrimSpace(sess.Title)
		}
		if title == "" {
			title = "Agent run in " + sess.Where
		}
		if project == "" || project == UnsortedProject {
			project = UnsortedProject
			if err := ensureUnsorted(ctx, home, all); err != nil {
				return 0, "", http.StatusInternalServerError, err
			}
		}
		body := strings.TrimSpace(req.Body)
		if body == "" {
			body = "An agent chat attached from Messenger (" + sess.Agent + " in " + sess.Cwd + ")."
		}
		if id, err = addProjectTask(ctx, home, pmAddReq{Project: project, Title: title, Body: body}); err != nil {
			return 0, "", http.StatusBadRequest, err
		}
	}
	run := pmRun{Harness: sess.Agent, Session: sess.SessionID, Cwd: sess.Cwd, Machine: sess.Machine, Terminal: sess.Terminal}
	if err := recordRun(ctx, home, id, run); err != nil {
		return 0, "", http.StatusInternalServerError, err
	}
	sid := strconv.FormatInt(id, 10)
	labels := map[string]string{"messenger": "1", "task": sid, "project": project, "where": project + " #" + sid}
	if res := h.Herdr.Call("terminal.label", map[string]any{"terminal": req.Terminal, "labels": labels}); res.Error != nil {
		// the run is recorded, and Projects finds the terminal by its run too
		log.Printf("projects: label %s with #%d: %s", req.Terminal, id, res.Error.Message)
	}
	return id, project, 0, nil
}

// PostAttach handles POST /api/projects/attach.
func (h *Handler) PostAttach(w http.ResponseWriter, r *http.Request) {
	if !agents.HerdrCSRF(w, r) {
		return
	}
	var req attachReq
	if err := readJSON(r, &req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	id, project, status, err := h.attachTerminal(r.Context(), pmHome(), req)
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	writeJSON(w, map[string]any{"id": id, "project": project})
}
