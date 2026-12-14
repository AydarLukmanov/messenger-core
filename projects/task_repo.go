// Task repository selection: explicit task paths win; a single declared project repo is the default.
package projects

import (
	"path/filepath"
	"regexp"
	"strings"
)

var declaredRepos = regexp.MustCompile(`(?im)^\s*Repos?:\s*([^\n]+)`)
var repoAnnotation = regexp.MustCompile(`\([^)]*\)`)
var declaredRepoPath = regexp.MustCompile(`(?:~/|/)[A-Za-z0-9._/-]+`)

func taskRepo(task *pmTask, projects []pmProject) string {
	if repo := strings.TrimSpace(task.Repo); repo != "" {
		return expandHome(repo)
	}
	paths := map[string]bool{}
	for _, p := range projects {
		if p.Name != task.Project {
			continue
		}
		for _, match := range declaredRepos.FindAllStringSubmatch(p.About, -1) {
			// Only the declaration, not paths in the description or parenthetical notes.
			declaration, _, _ := strings.Cut(repoAnnotation.ReplaceAllString(match[1], ""), ". ")
			for _, repo := range declaredRepoPath.FindAllString(declaration, -1) {
				paths[filepath.Clean(expandHome(strings.TrimRight(repo, ".")))] = true
			}
		}
	}
	if len(paths) == 1 {
		for repo := range paths {
			return repo
		}
	}
	return ""
}
