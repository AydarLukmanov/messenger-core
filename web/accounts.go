// Account handlers: the account list with the networks of this build, adding/removing accounts, and the
// generic sign-in plumbing the plugins' account cards use (actions, QR code, settings, reconnect).
package web

import (
	"context"
	"log"
	"net/http"
	"time"

	"messenger/network"
)

// netInfo is a network of this build as the UI sees it (web/src/core/nets.ts).
type netInfo struct {
	ID      string         `json:"id"`
	Prefix  string         `json:"prefix"`
	Name    string         `json:"name"`
	Letter  string         `json:"letter"`
	Color   string         `json:"color,omitempty"`
	How     string         `json:"how,omitempty"`
	Removes string         `json:"removes,omitempty"`
	Single  bool           `json:"single,omitempty"`
	UI      map[string]any `json:"ui,omitempty"`
}

func networks() []netInfo {
	list := []netInfo{}
	for _, d := range network.Drivers() {
		list = append(list, netInfo{ID: d.ID, Prefix: d.Prefix, Name: d.Name, Letter: d.Letter, Color: d.Color, How: d.How, Removes: d.Removes, Single: d.Single, UI: d.UI})
	}
	return list
}

func (s *Server) status(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	list := []map[string]any{}
	if s.Accts != nil {
		for _, acc := range s.Accts.List() {
			list = append(list, acc.Status())
		}
	}
	log.Printf("api/status: %d accounts in %s (%s)", len(list), time.Since(start), deviceOf(r))
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, map[string]any{"accounts": list, "networks": networks(), "authEnabled": s.Auth.Enabled()})
}

func (s *Server) addAccount(w http.ResponseWriter, r *http.Request) {
	var body struct{ Network string }
	if err := readJSON(r, &body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	acc, err := s.Accts.Add(body.Network)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, map[string]string{"id": acc.ID})
}

func (s *Server) removeAccount(w http.ResponseWriter, r *http.Request) {
	reply(w, okReply, s.Accts.Remove(r.PathValue("acct")), http.StatusBadRequest)
}

// accountAction: POST /api/accounts/{acct}/action/{name} with the form's fields as a JSON object of
// strings. Runs a button or form of the account's card (network.Actor).
func (s *Server) accountAction(w http.ResponseWriter, r *http.Request) {
	acc, err := s.Accts.Get(r.PathValue("acct"), "")
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	a, ok := acc.Client.(network.Actor)
	if !ok {
		http.Error(w, "this account has no actions", http.StatusBadRequest)
		return
	}
	values := map[string]string{}
	if r.ContentLength != 0 {
		if err := readJSON(r, &values); err != nil {
			http.Error(w, "the form must be a JSON object of strings", http.StatusBadRequest)
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	res, err := a.Action(ctx, r.PathValue("name"), network.ActionInput{Values: values, OAuthRedirect: s.oauthRedirectFor(r), W: w, R: r})
	if res.Handled {
		return
	}
	if err == nil {
		s.Hub.Publish("status", nil)
	}
	reply(w, res, err, http.StatusConflict)
}

// accountQR: GET /api/accounts/{acct}/qr.png, the login QR code (network.QRCoder).
func (s *Server) accountQR(w http.ResponseWriter, r *http.Request) {
	acc, err := s.Accts.Get(r.PathValue("acct"), "")
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	q, ok := acc.Client.(network.QRCoder)
	if !ok {
		http.Error(w, "this account has no QR code", http.StatusNotFound)
		return
	}
	png, err := q.LoginQR()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if png == nil {
		http.Error(w, "no QR code right now", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(png)
}

// accountSettings: POST /api/accounts/{acct}/settings with the settings to change (network.Configurable).
func (s *Server) accountSettings(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	if err := readJSON(r, &body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	reply(w, okReply, s.Accts.ApplySettings(r.PathValue("acct"), body), http.StatusBadRequest)
}
