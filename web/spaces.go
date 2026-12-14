// Chat spaces are shared by the signed-in user's devices. The active space stays local.
package web

import (
	"net/http"

	"messenger/store"
)

func (s *Server) spaces(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodPost {
		var ss store.Spaces
		r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
		if err := readJSON(r, &ss); err != nil || ss.Items == nil {
			http.Error(w, "invalid spaces", 400)
			return
		}
		if err := ss.Validate(); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		if err := s.Store.SaveSpaces(ss); err != nil {
			status := http.StatusInternalServerError
			if err == store.ErrSpaceConflict {
				status = http.StatusConflict
			}
			http.Error(w, err.Error(), status)
			return
		}
		s.Hub.Publish("spaces", nil)
	}
	ss, err := s.Store.Spaces()
	reply(w, ss, err, http.StatusInternalServerError)
}
