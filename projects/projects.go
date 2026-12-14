package projects

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	_ "github.com/mattn/go-sqlite3"

	"messenger/agents"
	"messenger/store"
)

// Projects view: projects and tasks from ~/projects/projects.db, which the pm command
// (a separate CLI, see INSTALL.md) owns and writes. Reads query SQLite directly; writes shell out to pm so
// markdown exports and git commits stay in sync. PM_HOME overrides the folder.

// statusUpstream answers errors from upstream services. Not 502: Cloudflare (the
// public tunnel) replaces an origin's 502 with its own HTML error page, hiding the real message.
const statusUpstream = 424 // http.StatusFailedDependency

// Handler serves the /api/projects/*, /api/agents/ask, and /api/agents/upload endpoints.
type Handler struct {
	Herdr   *agents.Herdr
	Store   *store.Store
	DataDir string
	Next    *NextGen
}

// NewHandler constructs a Projects HTTP handler with its NextGen state rooted at dataDir.
func NewHandler(dataDir string, herdr *agents.Herdr, st *store.Store) *Handler {
	return &Handler{
		Herdr:   herdr,
		Store:   st,
		DataDir: dataDir,
		Next:    NewNextGen(dataDir),
	}
}

// RegisterRoutes mounts all Projects and project-linked agent endpoints on mux.
func (h *Handler) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/projects", h.GetProjects)
	mux.HandleFunc("POST /api/projects", h.PostProject)
	mux.HandleFunc("POST /api/projects/tasks", h.PostProjectTask)
	mux.HandleFunc("POST /api/projects/tasks/{id}/edit", h.PostTaskEdit)
	mux.HandleFunc("GET /api/projects/attachments/{name}", h.GetProjectAttachment)
	mux.HandleFunc("POST /api/projects/triage", h.PostTriage)
	mux.HandleFunc("GET /api/deepseek/usage", h.GetDeepSeekUsage)
	mux.HandleFunc("POST /api/projects/tasks/{id}/done", h.PostTaskDone)
	mux.HandleFunc("POST /api/projects/tasks/{id}/drop", h.PostTaskDrop)
	mux.HandleFunc("POST /api/projects/tasks/{id}/run", h.PostTaskRun)
	mux.HandleFunc("POST /api/projects/attach", h.PostAttach)
	mux.HandleFunc("GET /api/projects/launch", h.GetLaunch)
	mux.HandleFunc("POST /api/projects/launch/presets", h.PostLaunchPresets)
	mux.HandleFunc("POST /api/projects/tasks/{id}/brief", h.PostTaskBrief)
	mux.HandleFunc("POST /api/projects/tasks/{id}/links", h.PostTaskLink)
	mux.HandleFunc("POST /api/agents/ask", h.PostAskAgent)
	mux.HandleFunc("POST /api/agents/upload", h.PostAgentUpload)
	mux.HandleFunc("GET /api/projects/next", h.GetNext)
	mux.HandleFunc("POST /api/projects/next", h.PostNext)
	mux.HandleFunc("POST /api/projects/next/decide", h.PostNextDecide)
	mux.HandleFunc("GET /api/projects/chats", h.GetChatProjects)
	mux.HandleFunc("POST /api/projects/chats", h.PostChatProject)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func readJSON(r *http.Request, v any) error { return json.NewDecoder(r.Body).Decode(v) }

func reply(w http.ResponseWriter, v any, err error, status int) {
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	writeJSON(w, v)
}

func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

type pmProject struct {
	Name    string `json:"name"`
	About   string `json:"about"`
	Todo    int    `json:"todo"`
	Done    int    `json:"done"`
	Dropped int    `json:"dropped"`
}

type pmLink struct {
	Ref      string `json:"ref"`
	Note     string `json:"note,omitempty"`
	ImageURL string `json:"imageUrl,omitempty"`
}

type pmTask struct {
	ID       int64    `json:"id"`
	Project  string   `json:"project"`
	Title    string   `json:"title"`
	Status   string   `json:"status"`
	Repo     string   `json:"repo,omitempty"`
	RepoAbs  string   `json:"repoAbs,omitempty"` // explicit repo or unambiguous project default, with ~ expanded
	Body     string   `json:"body,omitempty"`
	DoneWhen string   `json:"doneWhen,omitempty"`
	Left     string   `json:"left,omitempty"`
	Result   string   `json:"result,omitempty"`
	Created  string   `json:"created"`
	Updated  string   `json:"updated"`
	Links    []pmLink `json:"links,omitempty"`
	Runs     []pmRun  `json:"runs,omitempty"` // agent chats that worked on it (pm run), newest first
}

type pmAll struct {
	Home     string      `json:"home"`
	Missing  bool        `json:"missing,omitempty"`
	Projects []pmProject `json:"projects"`
	Tasks    []pmTask    `json:"tasks"`
}

func pmHome() string {
	if h := os.Getenv("PM_HOME"); h != "" {
		return h
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, "projects")
}

func expandHome(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		h, _ := os.UserHomeDir()
		return filepath.Join(h, strings.TrimPrefix(p, "~"))
	}
	return p
}

func loadProjects(home string) (*pmAll, error) {
	out := &pmAll{Home: home, Projects: []pmProject{}, Tasks: []pmTask{}}
	path := filepath.Join(home, "projects.db")
	if _, err := os.Stat(path); err != nil {
		out.Missing = true
		return out, nil
	}
	db, err := sql.Open("sqlite3", "file:"+path+"?mode=ro&_busy_timeout=2000")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	rows, err := db.Query(`SELECT p.name, p.about,
		(SELECT count(*) FROM tasks t WHERE t.project=p.name AND t.status='todo'),
		(SELECT count(*) FROM tasks t WHERE t.project=p.name AND t.status='done'),
		(SELECT count(*) FROM tasks t WHERE t.project=p.name AND t.status='dropped')
		FROM projects p ORDER BY p.name`)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var p pmProject
		if err := rows.Scan(&p.Name, &p.About, &p.Todo, &p.Done, &p.Dropped); err != nil {
			rows.Close()
			return nil, err
		}
		out.Projects = append(out.Projects, p)
	}
	rows.Close()
	links := map[int64][]pmLink{}
	if lr, err := db.Query("SELECT task_id, ref, note FROM links ORDER BY created"); err == nil {
		for lr.Next() {
			var id int64
			var l pmLink
			if lr.Scan(&id, &l.Ref, &l.Note) == nil {
				links[id] = append(links[id], l)
			}
		}
		lr.Close()
	}
	runs := loadRuns(db)
	rows, err = db.Query(`SELECT id, project, title, status, repo, body, done_when, left_note, result, created, updated
		FROM tasks ORDER BY updated DESC, id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var t pmTask
		if err := rows.Scan(&t.ID, &t.Project, &t.Title, &t.Status, &t.Repo, &t.Body, &t.DoneWhen, &t.Left, &t.Result, &t.Created, &t.Updated); err != nil {
			return nil, err
		}
		t.RepoAbs = taskRepo(&t, out.Projects)
		t.Links = links[t.ID]
		t.Runs = populateRunLogs(runs[t.ID])
		out.Tasks = append(out.Tasks, t)
	}
	return out, rows.Err()
}

// GetProjects handles GET /api/projects: every project and task (a few dozen rows; the view filters itself).
func (h *Handler) GetProjects(w http.ResponseWriter, r *http.Request) {
	home := pmHome()
	all, err := loadProjects(home)
	if err == nil {
		h.resolvePendingRuns(home, all)
		h.annotateAttachmentLinks(all)
	}
	reply(w, all, err, http.StatusInternalServerError)
}

type pmAddReq struct {
	Project  string `json:"project"`
	Title    string `json:"title"`
	Body     string `json:"body"`
	DoneWhen string `json:"doneWhen"`
	Repo     string `json:"repo"`
}

func pmBin() (string, error) {
	if p, err := exec.LookPath("pm"); err == nil {
		return p, nil
	}
	h, _ := os.UserHomeDir()
	for _, cand := range []string{
		filepath.Join(h, ".local", "bin", "pm"),
		"/opt/homebrew/bin/pm",
		"/usr/local/bin/pm",
	} {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand, nil
		}
	}
	return "", errors.New("pm command not found")
}

func addProjectTask(ctx context.Context, home string, req pmAddReq) (int64, error) {
	project := strings.TrimSpace(req.Project)
	title := strings.TrimSpace(req.Title)
	if project == "" {
		return 0, errors.New("project is required")
	}
	if title == "" {
		return 0, errors.New("title is required")
	}
	args := []string{"add", project, title}
	if b := strings.TrimSpace(req.Body); b != "" {
		args = append(args, "--body", b)
	}
	if d := strings.TrimSpace(req.DoneWhen); d != "" {
		args = append(args, "--done-when", d)
	}
	if repo := strings.TrimSpace(req.Repo); repo != "" {
		args = append(args, "--repo", repo)
	}
	out, err := pmExec(ctx, home, args...)
	if err != nil {
		return 0, err
	}
	idStr := strings.TrimPrefix(strings.TrimSpace(out), "#")
	id, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("unexpected pm output: %q", idStr)
	}
	return id, nil
}

// pmExec runs one pm command (PM_HOME=home when set) and returns its stdout; the error carries pm's message.
func pmExec(ctx context.Context, home string, args ...string) (string, error) {
	return pmExecInput(ctx, home, nil, args...)
}

func pmExecInput(ctx context.Context, home string, input io.Reader, args ...string) (string, error) {
	bin, err := pmBin()
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Stdin = input
	if home != "" {
		cmd.Env = append(os.Environ(), "PM_HOME="+home)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		return "", errors.New(msg)
	}
	return stdout.String(), nil
}

const (
	maxTaskAttachments   = 10
	maxTaskAttachmentLen = 15 << 20 // 15 MB per image
)

var taskImageExts = map[string]string{
	"image/png":  ".png",
	"image/jpeg": ".jpg",
	"image/gif":  ".gif",
	"image/webp": ".webp",
}

var taskImageTypes = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
}

func (h *Handler) taskAttachmentsDir() string {
	dir := filepath.Join(os.TempDir(), "messenger-task-attachments")
	if h.DataDir != "" {
		dir = filepath.Join(h.DataDir, "task-attachments")
	}
	if abs, err := filepath.Abs(dir); err == nil {
		return abs
	}
	return dir
}

func (h *Handler) annotateAttachmentLinks(all *pmAll) {
	if all == nil {
		return
	}
	dir := h.taskAttachmentsDir()
	prefix := dir + string(filepath.Separator)
	for i := range all.Tasks {
		for j := range all.Tasks[i].Links {
			ref := all.Tasks[i].Links[j].Ref
			if !strings.HasPrefix(ref, prefix) {
				continue
			}
			name := strings.TrimPrefix(ref, prefix)
			if name == "" || strings.ContainsAny(name, `/\`) || taskImageTypes[strings.ToLower(filepath.Ext(name))] == "" {
				continue
			}
			all.Tasks[i].Links[j].ImageURL = "/api/projects/attachments/" + url.PathEscape(name)
		}
	}
}

type taskAttachmentUpload struct {
	data []byte
	ext  string
	name string
}

func readTaskImageUploads(files []*multipart.FileHeader) ([]taskAttachmentUpload, error) {
	if len(files) > maxTaskAttachments {
		return nil, fmt.Errorf("too many screenshots (max %d)", maxTaskAttachments)
	}
	out := make([]taskAttachmentUpload, 0, len(files))
	for _, fh := range files {
		if fh.Size > maxTaskAttachmentLen {
			return nil, fmt.Errorf("%s is too large (max 15 MB)", fh.Filename)
		}
		f, err := fh.Open()
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(io.LimitReader(f, maxTaskAttachmentLen+1))
		f.Close()
		if err != nil {
			return nil, err
		}
		if len(data) > maxTaskAttachmentLen {
			return nil, fmt.Errorf("%s is too large (max 15 MB)", fh.Filename)
		}
		ctype := http.DetectContentType(data)
		ext := taskImageExts[ctype]
		if ext == "" {
			return nil, fmt.Errorf("%s must be a PNG, JPEG, GIF, or WebP image", fh.Filename)
		}
		out = append(out, taskAttachmentUpload{data: data, ext: ext, name: strings.TrimSpace(filepath.Base(fh.Filename))})
	}
	return out, nil
}

func saveTaskAttachments(ctx context.Context, home, dir string, taskID int64, uploads []taskAttachmentUpload) ([]string, error) {
	if len(uploads) == 0 {
		return nil, nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	var saved []string
	for i, u := range uploads {
		var rnd [6]byte
		_, _ = rand.Read(rnd[:])
		fname := fmt.Sprintf("task-%d-%d-%s%s", taskID, i+1, hex.EncodeToString(rnd[:]), u.ext)
		path := filepath.Join(dir, fname)
		if err := os.WriteFile(path, u.data, 0o600); err != nil {
			return saved, err
		}
		note := "screenshot"
		if u.name != "" && u.name != "." && u.name != "image.png" && u.name != "screenshot.png" && u.name != "blob" {
			note = "screenshot: " + u.name
		}
		if _, err := pmExec(ctx, home, "link", strconv.FormatInt(taskID, 10), path, note); err != nil {
			_ = os.Remove(path)
			return saved, err
		}
		saved = append(saved, path)
	}
	return saved, nil
}

// PostProjectTask handles POST /api/projects/tasks: create a new todo task via pm add (JSON or multipart/form-data with screenshots).
func (h *Handler) PostProjectTask(w http.ResponseWriter, r *http.Request) {
	var req pmAddReq
	var uploads []taskAttachmentUpload
	if strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "multipart/form-data") {
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			http.Error(w, "invalid form: "+err.Error(), http.StatusBadRequest)
			return
		}
		req = pmAddReq{
			Project:  r.FormValue("project"),
			Title:    r.FormValue("title"),
			Body:     r.FormValue("body"),
			DoneWhen: r.FormValue("doneWhen"),
			Repo:     r.FormValue("repo"),
		}
		if r.MultipartForm != nil {
			var err error
			uploads, err = readTaskImageUploads(r.MultipartForm.File["image"])
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
		}
	} else {
		if err := readJSON(r, &req); err != nil {
			http.Error(w, "invalid json", http.StatusBadRequest)
			return
		}
	}
	if strings.TrimSpace(req.Project) == "" || strings.TrimSpace(req.Title) == "" {
		http.Error(w, "project and title are required", http.StatusBadRequest)
		return
	}
	home := pmHome()
	id, err := addProjectTask(r.Context(), home, req)
	if err != nil {
		reply(w, nil, err, http.StatusInternalServerError)
		return
	}
	if _, err := saveTaskAttachments(r.Context(), home, h.taskAttachmentsDir(), id, uploads); err != nil {
		reply(w, nil, fmt.Errorf("created #%d, but failed to attach screenshot: %w", id, err), http.StatusInternalServerError)
		return
	}
	reply(w, map[string]int64{"id": id}, nil, http.StatusOK)
}

// PostAgentUpload handles POST /api/agents/upload: save screenshots to disk and return their absolute paths so an agent can read them.
func (h *Handler) PostAgentUpload(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "multipart/form-data") {
		http.Error(w, "multipart/form-data required", http.StatusBadRequest)
		return
	}
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		http.Error(w, "invalid form: "+err.Error(), http.StatusBadRequest)
		return
	}
	var files []*multipart.FileHeader
	if r.MultipartForm != nil {
		files = r.MultipartForm.File["image"]
	}
	if len(files) == 0 {
		http.Error(w, "at least one image is required", http.StatusBadRequest)
		return
	}
	uploads, err := readTaskImageUploads(files)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	dir := h.taskAttachmentsDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	paths := make([]string, 0, len(uploads))
	for i, u := range uploads {
		var rnd [6]byte
		_, _ = rand.Read(rnd[:])
		fname := fmt.Sprintf("shot-%d-%s%s", i+1, hex.EncodeToString(rnd[:]), u.ext)
		path := filepath.Join(dir, fname)
		if err := os.WriteFile(path, u.data, 0o600); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		paths = append(paths, path)
	}
	writeJSON(w, map[string][]string{"paths": paths})
}

// GetProjectAttachment handles GET /api/projects/attachments/{name}: serve a screenshot attached to a project task.
func (h *Handler) GetProjectAttachment(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`+"\x00") || filepath.Base(name) != name {
		http.Error(w, "invalid attachment name", http.StatusBadRequest)
		return
	}
	ctype := taskImageTypes[strings.ToLower(filepath.Ext(name))]
	if ctype == "" {
		http.Error(w, "unsupported attachment type", http.StatusForbidden)
		return
	}
	path := filepath.Join(h.taskAttachmentsDir(), name)
	f, err := os.Open(path)
	if err != nil {
		http.Error(w, "attachment not found", http.StatusNotFound)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		http.Error(w, "attachment not found", http.StatusNotFound)
		return
	}
	hdr := w.Header()
	hdr.Set("Content-Type", ctype)
	hdr.Set("Content-Length", strconv.FormatInt(st.Size(), 10))
	hdr.Set("X-Content-Type-Options", "nosniff")
	hdr.Set("Cache-Control", "private, max-age=3600")
	_, _ = io.Copy(w, io.LimitReader(f, st.Size()))
}

// PostTaskEdit updates the task text via pm set. Omitted fields retain their current values.
func (h *Handler) PostTaskEdit(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "invalid task id", http.StatusBadRequest)
		return
	}
	var req struct {
		Title *string `json:"title"`
		Body  *string `json:"body"`
	}
	if err := readJSON(r, &req); err != nil || (req.Title == nil && req.Body == nil) {
		http.Error(w, "provide a title or description", http.StatusBadRequest)
		return
	}
	if req.Title != nil {
		*req.Title = strings.TrimSpace(*req.Title)
		if *req.Title == "" {
			http.Error(w, "title is required", http.StatusBadRequest)
			return
		}
	}
	home := pmHome()
	for _, field := range []struct {
		name, label string
		value       *string
	}{
		{"body", "description", req.Body},
		{"title", "title", req.Title},
	} {
		if field.value == nil {
			continue
		}
		_, err := pmExecInput(r.Context(), home, strings.NewReader(*field.value), "set", strconv.FormatInt(id, 10), field.name, "-")
		if err != nil {
			reply(w, nil, fmt.Errorf("could not finish saving %s: %w", field.label, err), http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, map[string]int64{"id": id})
}

// PostTaskDone handles POST /api/projects/tasks/{id}/done.
func (h *Handler) PostTaskDone(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "invalid task id", http.StatusBadRequest)
		return
	}
	_, err = pmExec(r.Context(), pmHome(), "done", strconv.FormatInt(id, 10), "Marked done in Projects.")
	reply(w, map[string]int64{"id": id}, err, http.StatusInternalServerError)
}

// PostTaskDrop handles POST /api/projects/tasks/{id}/drop: the user changed their mind (Discard in Projects).
// pm keeps the task as dropped, so it isn't proposed again.
func (h *Handler) PostTaskDrop(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "invalid task id", http.StatusBadRequest)
		return
	}
	_, err = pmExec(r.Context(), pmHome(), "drop", strconv.FormatInt(id, 10), "Discarded in Projects.")
	reply(w, map[string]int64{"id": id}, err, http.StatusInternalServerError)
}

type pmNewProjectReq struct {
	Name  string `json:"name"`
	About string `json:"about"`
	Repo  string `json:"repo"`
}

type errBadProject struct{ msg string }

func (e errBadProject) Error() string { return e.msg }

var projectNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

// projectAbout builds the description in the same shape agents write: "Repos: <repo>. <about>".
func projectAbout(repo, about string) string {
	repo, about = strings.TrimSpace(repo), strings.TrimSpace(about)
	switch {
	case repo == "":
		return about
	case about == "":
		return "Repos: " + repo
	default:
		return "Repos: " + repo + ". " + about
	}
}

// createProject runs `pm project <name> --about ...`; pm upserts, so an existing name is refused here
// to keep a typo from overwriting another project's description.
func createProject(ctx context.Context, home string, req pmNewProjectReq) (string, error) {
	name := strings.ToLower(strings.TrimSpace(req.Name))
	if !projectNameRe.MatchString(name) {
		return "", errBadProject{"name: lowercase letters, digits and dashes, e.g. my-app"}
	}
	if all, err := loadProjects(home); err == nil {
		for _, p := range all.Projects {
			if p.Name == name {
				return "", errBadProject{fmt.Sprintf("project %q already exists", name)}
			}
		}
	}
	_, err := pmExec(ctx, home, "project", name, "--about", projectAbout(req.Repo, req.About))
	return name, err
}

// PostProject handles POST /api/projects: create a project (pm project <name> --about ...).
func (h *Handler) PostProject(w http.ResponseWriter, r *http.Request) {
	var req pmNewProjectReq
	if err := readJSON(r, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	name, err := createProject(r.Context(), pmHome(), req)
	var bad errBadProject
	if errors.As(err, &bad) {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	reply(w, map[string]string{"name": name}, err, http.StatusInternalServerError)
}
