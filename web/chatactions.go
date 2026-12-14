// Chat management: mute, pin, archive, mark read, delete/leave, synced to the network when supported.
package web

import (
	"context"
	"errors"
	"log"
	"net/http"
	"time"

	"messenger/network"
	"messenger/store"
)

func init() { commandKinds["POST /api/chats/{id}/manage"] = "chat.manage" }

var chatActionKinds = map[string]bool{"mute": true, "unmute": true, "pin": true, "unpin": true,
	"archive": true, "unarchive": true, "read": true, "delete": true}

func (s *Server) manageChat(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var a network.ChatAction
	if err := readJSON(r, &a); err != nil || !chatActionKinds[a.Kind] {
		http.Error(w, "unknown chat action", http.StatusBadRequest)
		return
	}
	if a.Kind == "mute" && (a.Until <= 0 || a.Until > time.Now().AddDate(50, 0, 0).Unix()) {
		a.Until = store.MuteForever
	}
	if _, err := s.Store.Chat(id); err != nil {
		http.Error(w, "chat not found", http.StatusNotFound)
		return
	}
	note(r, "action", a.Kind)
	synced := false
	if c, err := clientOf[network.ChatManager](s, id, ""); err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		err = c.ManageChat(ctx, id, a)
		cancel()
		switch {
		case err == nil:
			synced = true
		case errors.Is(err, network.ErrLocalOnly):
		default:
			log.Printf("%v: %s %s: %v", c, a.Kind, id, err)
			http.Error(w, err.Error(), statusUpstream)
			return
		}
	}
	if err := applyChatAction(s.Store, id, a); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.Hub.Publish("chats", nil)
	writeJSON(w, map[string]bool{"ok": true, "synced": synced})
}

// applyChatAction records an action's result in the local store.
func applyChatAction(s *store.Store, id string, a network.ChatAction) error {
	switch a.Kind {
	case "mute":
		return s.SetMutedUntil(id, a.Until)
	case "unmute":
		return s.SetMutedUntil(id, 0)
	case "pin", "unpin":
		return s.SetPinned(id, a.Kind == "pin")
	case "archive", "unarchive":
		return s.SetArchived(id, a.Kind == "archive")
	case "read":
		return s.SetUnread(id, 0)
	case "delete":
		return s.DeleteChat(id)
	}
	return nil
}
