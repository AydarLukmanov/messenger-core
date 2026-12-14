// Dictation history: SQLite persistence and HTTP routes for saved dictations.
package voice

// Dictation history: every dictation (dictate.go) is saved here as it is heard, so a text that
// didn't get into the box (or got lost) can be copied later from the Dictations view (web/src/Dictations.tsx).

import (
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"messenger/store"
)

func init() {
	store.RegisterMigration(
		`CREATE TABLE IF NOT EXISTS dictations (
			id         TEXT PRIMARY KEY,
			started_at INTEGER NOT NULL,          -- unix milliseconds
			updated_at INTEGER NOT NULL,
			source     TEXT NOT NULL DEFAULT '',  -- composer | agents
			text       TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE INDEX IF NOT EXISTS dictations_started ON dictations(started_at DESC)`,
	)
}

type dictation struct {
	ID        string `json:"id"`
	StartedAt int64  `json:"startedAt"`
	UpdatedAt int64  `json:"updatedAt"`
	Source    string `json:"source"`
	Text      string `json:"text"`
}

// dictationRecord collects one dictation's utterances and saves the text so far: at once on a finished
// utterance, at most every 2 s while words are still coming, and at the end.
type dictationRecord struct {
	store   *store.Store
	mu      sync.Mutex
	d       dictation
	order   []string
	texts   map[string]string
	final   map[string]bool
	savedAt time.Time
	dirty   bool
}

func newDictationRecord(st *store.Store, source string) *dictationRecord {
	now := time.Now().UnixMilli()
	return &dictationRecord{store: st, d: dictation{ID: newUUID(), StartedAt: now, UpdatedAt: now, Source: source},
		texts: map[string]string{}, final: map[string]bool{}}
}

func (r *dictationRecord) update(id, text string, final bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.texts[id]; !ok {
		r.order = append(r.order, id)
	}
	if r.final[id] && !final {
		return // a late partial never replaces the finished text
	}
	r.texts[id] = text
	r.final[id] = r.final[id] || final
	r.dirty = true
	if final || time.Since(r.savedAt) > 2*time.Second {
		r.saveLocked()
	}
}

func (r *dictationRecord) save() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dirty {
		r.saveLocked()
	}
}

func (r *dictationRecord) saveLocked() {
	parts := make([]string, 0, len(r.order))
	for _, id := range r.order {
		if t := r.texts[id]; t != "" {
			parts = append(parts, t)
		}
	}
	text := strings.Join(strings.Fields(strings.Join(parts, " ")), " ")
	r.dirty = false
	r.savedAt = time.Now()
	if text == "" || r.store == nil {
		return
	}
	r.d.Text, r.d.UpdatedAt = text, time.Now().UnixMilli()
	if _, err := r.store.DB().Exec(`INSERT INTO dictations (id, started_at, updated_at, source, text) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at, text = excluded.text`,
		r.d.ID, r.d.StartedAt, r.d.UpdatedAt, r.d.Source, r.d.Text); err != nil {
		log.Printf("dictations: save: %v", err)
	}
}

func (h *Handler) dictationRoutes(mux *http.ServeMux) {
	mux.Handle("GET /api/dictations", noStore(http.HandlerFunc(h.dictations)))
	mux.Handle("POST /api/dictations/{id}/remove", noStore(http.HandlerFunc(h.removeDictation)))
}

// GET /api/dictations: the latest 300, newest first.
func (h *Handler) dictations(w http.ResponseWriter, r *http.Request) {
	rows, err := h.Store.DB().QueryContext(r.Context(),
		`SELECT id, started_at, updated_at, source, text FROM dictations ORDER BY started_at DESC LIMIT 300`)
	if err != nil {
		log.Printf("dictations: %v", err)
		http.Error(w, "Could not read the dictations", http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	list := []dictation{}
	for rows.Next() {
		var d dictation
		if rows.Scan(&d.ID, &d.StartedAt, &d.UpdatedAt, &d.Source, &d.Text) == nil {
			list = append(list, d)
		}
	}
	writeJSON(w, list)
}

func (h *Handler) removeDictation(w http.ResponseWriter, r *http.Request) {
	if _, err := h.Store.DB().ExecContext(r.Context(), `DELETE FROM dictations WHERE id = ?`, r.PathValue("id")); err != nil {
		log.Printf("dictations: remove: %v", err)
		http.Error(w, "Could not remove the dictation", http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]bool{"ok": true})
}
