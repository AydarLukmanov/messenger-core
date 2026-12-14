package projects

import (
	"net/http"
	"strings"

	"messenger/agents"
	"messenger/store"
)

// Chat projects page (ChatProjects.tsx): which pm projects are discussed in which chat.
//   - GET  /api/projects/chats → {projects: [{name, about, todo}], links: [{chatId, project, often, note, updated}]}
//   - POST /api/projects/chats {chatId, project, often, note, remove}: set or remove one link.
// The links live in the messenger DB (store/chat_projects.go), the project names come from pm.

type chatProjectsResp struct {
	Projects []pmProject          `json:"projects"`
	Links    []store.ChatProject `json:"links"`
}

// GetChatProjects handles GET /api/projects/chats.
func (h *Handler) GetChatProjects(w http.ResponseWriter, r *http.Request) {
	all, err := loadProjects(pmHome())
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	links, err := h.Store.ChatProjects()
	reply(w, chatProjectsResp{Projects: all.Projects, Links: links}, err, http.StatusInternalServerError)
}

// PostChatProject handles POST /api/projects/chats.
func (h *Handler) PostChatProject(w http.ResponseWriter, r *http.Request) {
	if !agents.HerdrCSRF(w, r) {
		return
	}
	var req struct {
		store.ChatProject
		Remove bool `json:"remove"`
	}
	if err := readJSON(r, &req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	req.ChatID, req.Project = strings.TrimSpace(req.ChatID), strings.TrimSpace(req.Project)
	if req.ChatID == "" || req.Project == "" {
		http.Error(w, "chatId and project are required", http.StatusBadRequest)
		return
	}
	if req.Remove {
		err := h.Store.RemoveChatProject(req.ChatID, req.Project)
		reply(w, map[string]bool{"ok": err == nil}, err, http.StatusInternalServerError)
		return
	}
	if !store.ChatProjectOften[req.Often] {
		http.Error(w, "often must be main, often, sometimes, rarely or empty", http.StatusBadRequest)
		return
	}
	if len(req.Note) > 2000 {
		http.Error(w, "note is too long", http.StatusBadRequest)
		return
	}
	if _, err := h.Store.Chat(req.ChatID); err != nil {
		http.Error(w, "no such chat", http.StatusBadRequest)
		return
	}
	all, err := loadProjects(pmHome())
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	known := false
	for _, p := range all.Projects {
		known = known || p.Name == req.Project
	}
	if !known {
		http.Error(w, "no such project: "+req.Project, http.StatusBadRequest)
		return
	}
	err = h.Store.SetChatProject(req.ChatProject)
	reply(w, map[string]bool{"ok": err == nil}, err, http.StatusInternalServerError)
}
