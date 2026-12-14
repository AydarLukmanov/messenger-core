// Task launch directory regressions: project defaults, overrides, ambiguity and life.
package projects

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadedTaskUsesProjectRepoInBrief(t *testing.T) {
	home := t.TempDir()
	db, err := sql.Open("sqlite3", filepath.Join(home, "projects.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, query := range []string{
		`CREATE TABLE projects (name TEXT, about TEXT)`,
		`CREATE TABLE tasks (id INTEGER, project TEXT, title TEXT, status TEXT, repo TEXT, body TEXT, done_when TEXT, left_note TEXT, result TEXT, created TEXT, updated TEXT)`,
		`INSERT INTO projects VALUES ('app', 'Repos: /tmp/project. Personal data: /tmp/data')`,
		`INSERT INTO tasks VALUES (1, 'app', 'Read clearly', 'todo', '', '', '', '', '', '', '')`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	all, err := loadProjects(home)
	if err != nil {
		t.Fatal(err)
	}
	if len(all.Tasks) != 1 {
		t.Fatalf("tasks: %+v", all.Tasks)
	}
	task := &all.Tasks[0]
	if task.Repo != "" {
		t.Fatalf("inference changed explicit repo: %q", task.Repo)
	}
	place, err := placeRun(nil, home, task, "")
	if err != nil || place.Cwd != "/tmp/project" {
		t.Fatalf("place: %+v, %v", place, err)
	}
	brief, _ := taskBrief(task, place, false, "", "")
	if !strings.Contains(brief, `of project "app", in /tmp/project.`) {
		t.Fatalf("wrong launch brief: %s", brief)
	}
}

func TestTaskRepoLaunch(t *testing.T) {
	for _, tc := range []struct {
		name, project, about, explicit, want string
	}{
		{"project default", "messenger", "Repos: ~/apps/messenger (source only). Personal install: ~/.messenger", "", expandHome("~/apps/messenger")},
		{"explicit override", "messenger", "Repos: ~/apps/messenger", "/tmp/override", "/tmp/override"},
		{"tilde override", "messenger", "Repos: /tmp/repo", "~/other", expandHome("~/other")},
		{"multiple repos", "app", "Repos: /tmp/server, /tmp/client. App.", "", ""},
		{"no declaration", "app", "Notes in ~/apps/app", "", ""},
		{"missing repo", "app", "", "", ""},
		{"life", "life", "Repos: ~/projects (the meta level: tasks in ~/projects/life/weeks/). Root project.", "", expandHome("~/projects")},
		{"duplicate paths", "app", "Repos: ~/apps/app, ~/apps/app/.", "", expandHome("~/apps/app")},
		{"absolute path", "app", "Repos: /tmp/app. Description.", "", "/tmp/app"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			task := pmTask{Project: tc.project, Repo: tc.explicit}
			task.RepoAbs = taskRepo(&task, []pmProject{{Name: tc.project, About: tc.about}, {Name: "other", About: "Repos: /wrong"}})
			if task.RepoAbs != tc.want {
				t.Fatalf("repo = %q, want %q", task.RepoAbs, tc.want)
			}
			place, err := placeRun(nil, "/pm-home", &task, "local")
			want := tc.want
			if want == "" {
				want = "/pm-home"
			}
			if err != nil || place.Cwd != want {
				t.Fatalf("place = %+v, %v; want %q", place, err, want)
			}
		})
	}
}
