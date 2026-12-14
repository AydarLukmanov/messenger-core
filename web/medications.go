// Meds view HTTP handlers: list, add, and remove recorded medication doses.
package web

import (
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type medicationDose struct {
	ID         int64  `json:"id"`
	Medication string `json:"medication"`
	Amount     string `json:"amount"`
	TakenAt    int64  `json:"takenAt"` // Unix milliseconds
}

func (s *Server) medicationRoutes(mux *http.ServeMux) {
	mux.Handle("GET /api/meds/doses", noStore(http.HandlerFunc(s.medicationDoses)))
	mux.Handle("POST /api/meds/doses", noStore(http.HandlerFunc(s.addMedicationDose)))
	mux.Handle("POST /api/meds/doses/{dose}/remove", noStore(http.HandlerFunc(s.removeMedicationDose)))
}

func medicationError(w http.ResponseWriter, err error) {
	log.Printf("medication log: %v", err)
	http.Error(w, "Could not access the medication log", http.StatusInternalServerError)
}

func (s *Server) medicationDoses(w http.ResponseWriter, r *http.Request) {
	rows, err := s.Store.DB().QueryContext(r.Context(), `
		SELECT id, medication, amount, taken_at FROM medication_doses ORDER BY taken_at DESC, id DESC`)
	if err != nil {
		medicationError(w, err)
		return
	}
	defer rows.Close()
	doses := []medicationDose{}
	for rows.Next() {
		var dose medicationDose
		if err := rows.Scan(&dose.ID, &dose.Medication, &dose.Amount, &dose.TakenAt); err != nil {
			medicationError(w, err)
			return
		}
		doses = append(doses, dose)
	}
	if err := rows.Err(); err != nil {
		medicationError(w, err)
		return
	}
	writeJSON(w, doses)
}

func (s *Server) addMedicationDose(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var dose medicationDose
	if err := readJSON(r, &dose); err != nil {
		http.Error(w, "Invalid dose entry", http.StatusBadRequest)
		return
	}
	dose.Medication = strings.TrimSpace(dose.Medication)
	dose.Amount = strings.TrimSpace(dose.Amount)
	if dose.Medication == "" || utf8.RuneCountInString(dose.Medication) > 80 || utf8.RuneCountInString(dose.Amount) > 60 {
		http.Error(w, "Enter a medication name up to 80 characters and an optional amount up to 60 characters", http.StatusBadRequest)
		return
	}
	if dose.TakenAt <= 0 || dose.TakenAt > time.Now().UnixMilli() {
		http.Error(w, "Enter a valid date and time in the past", http.StatusBadRequest)
		return
	}
	// Retrying an identical submission returns the already recorded dose.
	err := s.Store.DB().QueryRowContext(r.Context(), `
		INSERT INTO medication_doses (medication, amount, taken_at) VALUES (?, ?, ?)
		ON CONFLICT (medication, amount, taken_at) DO UPDATE SET taken_at = excluded.taken_at
		RETURNING id, medication, amount, taken_at`, dose.Medication, dose.Amount, dose.TakenAt).
		Scan(&dose.ID, &dose.Medication, &dose.Amount, &dose.TakenAt)
	if err != nil {
		medicationError(w, err)
		return
	}
	writeJSON(w, dose)
}

func (s *Server) removeMedicationDose(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("dose"), 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "Invalid dose ID", http.StatusBadRequest)
		return
	}
	if _, err := s.Store.DB().ExecContext(r.Context(), `DELETE FROM medication_doses WHERE id = ?`, id); err != nil {
		medicationError(w, err)
		return
	}
	writeJSON(w, okReply)
}
