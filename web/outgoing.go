// Outgoing message queue: agent-drafted messages held for user approval before sending.
package web

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"mime"
	"net/http"
	"net/mail"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"messenger/network"
	"messenger/store"
)

func init() {
	store.RegisterMigration(
		`CREATE TABLE IF NOT EXISTS outgoing (
			id         INTEGER PRIMARY KEY AUTOINCREMENT,
			chat_id    TEXT NOT NULL,
			topic      INTEGER NOT NULL DEFAULT 0,
			reply_to   TEXT NOT NULL DEFAULT '',
			text       TEXT NOT NULL,
			note       TEXT NOT NULL DEFAULT '',  -- why: what the agent says about it
			task       TEXT NOT NULL DEFAULT '',  -- pm task id, when it is for one
			created_at INTEGER NOT NULL,          -- unix milliseconds
			status     TEXT NOT NULL DEFAULT 'pending', -- pending | sending | sent | failed | discarded
			decided_at INTEGER NOT NULL DEFAULT 0,
			error      TEXT NOT NULL DEFAULT '',
			sent_id    TEXT NOT NULL DEFAULT ''   -- the sent message's ID
		)`,
		`CREATE INDEX IF NOT EXISTS outgoing_status ON outgoing(status, created_at)`,
		// an attached picture or file (msg send --file), sent together with the text as its caption
		`ALTER TABLE outgoing ADD COLUMN file_name TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE outgoing ADD COLUMN file_mime TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE outgoing ADD COLUMN file BLOB`,
		// a new email (msg send --email): no chat yet; sent from this email account to email_to on approval
		`ALTER TABLE outgoing ADD COLUMN account TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE outgoing ADD COLUMN email_to TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE outgoing ADD COLUMN subject TEXT NOT NULL DEFAULT ''`,
	)
}

type outgoingItem struct {
	ID        int64  `json:"id"`
	ChatID    string `json:"chatId"`
	ChatName  string `json:"chatName"`
	Network   string `json:"network"`
	Topic     int    `json:"topic,omitempty"`
	ReplyTo   string `json:"replyTo,omitempty"`
	ReplyText string `json:"replyText,omitempty"`
	ReplyFrom string `json:"replyFrom,omitempty"`
	Text      string `json:"text"`
	Note      string `json:"note,omitempty"`
	Task      string `json:"task,omitempty"`
	CreatedAt int64  `json:"createdAt"`
	Status    string `json:"status"`
	DecidedAt int64  `json:"decidedAt,omitempty"`
	Error     string `json:"error,omitempty"`
	SentID    string `json:"sentId,omitempty"`
	FileName  string `json:"fileName,omitempty"`
	FileMime  string `json:"fileMime,omitempty"`
	FileSize  int64  `json:"fileSize,omitempty"`
	Parts     int    `json:"parts,omitempty"`   // > 1: too long for one message of its network, goes as this many (network/split.go)
	Limit     int    `json:"limit,omitempty"`   // the network's limit for this text (message or caption), 0 = none
	Account   string `json:"account,omitempty"` // new email: the email account it goes from
	From      string `json:"from,omitempty"`    // new email: that account's address
	EmailTo   string `json:"emailTo,omitempty"` // new email: the recipient (no chat exists yet)
	Subject   string `json:"subject,omitempty"`
}

const outgoingCols = `id, chat_id, topic, reply_to, text, note, task, created_at, status, decided_at, error, sent_id, file_name, file_mime, COALESCE(length(file), 0), account, email_to, subject`

func scanOutgoing(sc store.Scanner) (outgoingItem, error) {
	var o outgoingItem
	err := sc.Scan(&o.ID, &o.ChatID, &o.Topic, &o.ReplyTo, &o.Text, &o.Note, &o.Task, &o.CreatedAt, &o.Status, &o.DecidedAt, &o.Error, &o.SentID, &o.FileName, &o.FileMime, &o.FileSize, &o.Account, &o.EmailTo, &o.Subject)
	return o, err
}

// fillOutgoing adds the chat's name and the quoted message, for the view.
func (s *Server) fillOutgoing(o *outgoingItem) {
	if o.EmailTo != "" {
		o.ChatName = o.EmailTo
		if acc, err := s.Accts.Get(o.Account, ""); err == nil {
			o.Network, o.From = acc.Network, acc.Client.Label()
		}
		return
	}
	if c, err := s.Store.Chat(o.ChatID); err == nil {
		o.ChatName, o.Network = c.Name, c.Network
	}
	o.Parts, o.Limit = network.Parts(o.Network, o.Text, o.FileSize > 0)
	if o.ReplyTo != "" {
		if m, err := s.Store.Message(o.ChatID, o.ReplyTo); err == nil {
			o.ReplyText, o.ReplyFrom = m.Text, m.Sender
			if m.FromMe {
				o.ReplyFrom = "You"
			}
		}
	}
}

func (s *Server) outgoingRoutes(mux *http.ServeMux) {
	mux.Handle("GET /api/outgoing", noStore(http.HandlerFunc(s.listOutgoing)))
	mux.Handle("GET /api/outgoing/count", noStore(http.HandlerFunc(s.countOutgoing)))
	mux.Handle("POST /api/outgoing/{oid}/send", noStore(http.HandlerFunc(s.sendOutgoing)))
	mux.Handle("POST /api/outgoing/{oid}/edit", noStore(http.HandlerFunc(s.editOutgoing)))
	mux.Handle("POST /api/outgoing/{oid}/discard", noStore(http.HandlerFunc(s.discardOutgoing)))
	mux.Handle("GET /api/outgoing/{oid}/file", noStore(http.HandlerFunc(s.outgoingFile)))
}

func (s *Server) pendingOutgoing() int {
	var n int
	_ = s.Store.DB().QueryRow(`SELECT count(*) FROM outgoing WHERE status IN ('pending', 'failed')`).Scan(&n)
	return n
}

func (s *Server) publishOutgoing() {
	s.Hub.Publish("outgoing", map[string]int{"pending": s.pendingOutgoing()})
}

// listOutgoing: the waiting ones (oldest first, the order they would go out in), then the last 50 decided.
func (s *Server) listOutgoing(w http.ResponseWriter, r *http.Request) {
	q := func(where string) ([]outgoingItem, error) {
		return store.Collect(s.Store.DB(), scanOutgoing, `SELECT `+outgoingCols+` FROM outgoing WHERE `+where)
	}
	waiting, err := q(`status IN ('pending', 'sending', 'failed') ORDER BY created_at, id`)
	if err == nil {
		var done []outgoingItem
		done, err = q(`status IN ('sent', 'discarded') ORDER BY decided_at DESC, id DESC LIMIT 50`)
		waiting = append(waiting, done...)
	}
	if err != nil {
		log.Printf("outgoing: %v", err)
		http.Error(w, "Could not read the outgoing messages", http.StatusInternalServerError)
		return
	}
	if waiting == nil {
		waiting = []outgoingItem{}
	}
	for i := range waiting {
		s.fillOutgoing(&waiting[i])
	}
	writeJSON(w, waiting)
}

func (s *Server) countOutgoing(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]int{"pending": s.pendingOutgoing()})
}

func outgoingID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("oid"), 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "bad id", http.StatusBadRequest)
		return 0, false
	}
	return id, true
}

const maxOutgoingText = 20000

// sendOutgoing: the user approved it (optionally with edited text). Only pending or failed items go out,
// and the status moves to 'sending' first, so a double click never sends twice.
func (s *Server) sendOutgoing(w http.ResponseWriter, r *http.Request) {
	id, ok := outgoingID(w, r)
	if !ok {
		return
	}
	var body struct{ Text *string }
	_ = readJSON(r, &body)
	if body.Text != nil {
		t := strings.TrimSpace(*body.Text)
		if (t == "" && !s.outgoingHasFile(id)) || utf8.RuneCountInString(t) > maxOutgoingText {
			http.Error(w, "empty message", http.StatusBadRequest)
			return
		}
		if _, err := s.Store.DB().Exec(`UPDATE outgoing SET text = ? WHERE id = ? AND status IN ('pending', 'failed')`, t, id); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	res, err := s.Store.DB().Exec(`UPDATE outgoing SET status = 'sending', error = '' WHERE id = ? AND status IN ('pending', 'failed')`, id)
	if n, _ := res.RowsAffected(); err != nil || n == 0 {
		http.Error(w, "this message was already sent or discarded", http.StatusConflict)
		return
	}
	o, err := scanOutgoing(s.Store.DB().QueryRow(`SELECT `+outgoingCols+` FROM outgoing WHERE id = ?`, id))
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	note(r, "chatId", o.ChatID)
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	m, err := s.deliverOutgoing(ctx, o)
	now := time.Now().UnixMilli()
	if err != nil {
		_, _ = s.Store.DB().Exec(`UPDATE outgoing SET status = 'failed', error = ?, decided_at = ? WHERE id = ?`, err.Error(), now, id)
		s.publishOutgoing()
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	note(r, "msgId", m.ID)
	_, _ = s.Store.DB().Exec(`UPDATE outgoing SET status = 'sent', sent_id = ?, decided_at = ? WHERE id = ?`, m.ID, now, id)
	s.publishOutgoing()
	o.Status, o.SentID, o.DecidedAt = "sent", m.ID, now
	s.fillOutgoing(&o)
	writeJSON(w, o)
}

// deliverOutgoing sends an approved item: plain text, or its attached file with the text as caption
// (a picture as a photo when the network can, anything else as a document).
func (s *Server) deliverOutgoing(ctx context.Context, o outgoingItem) (store.Message, error) {
	if o.EmailTo != "" { // a new email: starts its own thread
		gm, _, err := s.outgoingEmailer(o.Account)
		if err != nil {
			return store.Message{}, err
		}
		id, err := gm.Compose(ctx, o.EmailTo, "", o.Subject, o.Text)
		return store.Message{ID: id}, err
	}
	if !s.quotes(o.ChatID) {
		o.ReplyTo = "" // queued before the network said it can't quote: send it as a plain message
	}
	if o.FileSize == 0 {
		c, err := clientOf[network.Client](s, o.ChatID, "")
		if err != nil {
			return store.Message{}, err
		}
		return c.Send(ctx, o.ChatID, o.Text, o.Topic, o.ReplyTo)
	}
	var data []byte
	if err := s.Store.DB().QueryRow(`SELECT file FROM outgoing WHERE id = ?`, o.ID).Scan(&data); err != nil {
		return store.Message{}, err
	}
	var m store.Message
	var err error
	if isPhoto(o.FileMime) {
		var c network.ImageSender
		if c, err = clientOf[network.ImageSender](s, o.ChatID, "sending images is not supported for this network yet"); err == nil {
			m, err = c.SendImage(ctx, o.ChatID, data, o.FileMime, o.Text, o.Topic, o.ReplyTo)
		}
	} else {
		var c network.FileSender
		if c, err = clientOf[network.FileSender](s, o.ChatID, "sending files is not supported for this network yet"); err == nil {
			m, err = c.SendFile(ctx, o.ChatID, data, o.FileName, o.FileMime, o.Text, o.Topic, o.ReplyTo)
		}
	}
	if err == nil && os.MkdirAll(s.MediaDir, 0o700) == nil { // our own copy, so it shows without downloading it back
		_ = os.WriteFile(s.mediaPath(m.ChatID, m.ID), data, 0o600)
	}
	return m, err
}

// isPhoto: pictures the networks take as photos (others, e.g. SVG, go as documents).
func isPhoto(mime string) bool {
	switch mime {
	case "image/jpeg", "image/png", "image/webp", "image/gif":
		return true
	}
	return false
}

func (s *Server) outgoingHasFile(id int64) bool {
	var n int64
	_ = s.Store.DB().QueryRow(`SELECT COALESCE(length(file), 0) FROM outgoing WHERE id = ?`, id).Scan(&n)
	return n > 0
}

// outgoingFile: GET /api/outgoing/{oid}/file, the attachment for the preview in Outgoing. Agent-supplied
// content: sandboxed and never sniffed; only pictures are shown inline.
func (s *Server) outgoingFile(w http.ResponseWriter, r *http.Request) {
	id, ok := outgoingID(w, r)
	if !ok {
		return
	}
	var name, mimeType string
	var data []byte
	err := s.Store.DB().QueryRow(`SELECT file_name, file_mime, file FROM outgoing WHERE id = ?`, id).Scan(&name, &mimeType, &data)
	if err != nil || len(data) == 0 {
		http.NotFound(w, r)
		return
	}
	h := w.Header()
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	disp := "attachment"
	if isPhoto(mimeType) {
		disp = "inline"
		h.Set("Content-Type", mimeType)
	} else {
		h.Set("Content-Type", "application/octet-stream")
	}
	h.Set("Content-Disposition", mime.FormatMediaType(disp, map[string]string{"filename": name}))
	_, _ = w.Write(data)
}

func (s *Server) editOutgoing(w http.ResponseWriter, r *http.Request) {
	id, ok := outgoingID(w, r)
	if !ok {
		return
	}
	var body struct{ Text string }
	if err := readJSON(r, &body); err != nil {
		http.Error(w, "empty message", http.StatusBadRequest)
		return
	}
	if s.setOutgoingText(w, id, body.Text) {
		writeJSON(w, okReply)
	}
}

// setOutgoingText replaces the text of a still-waiting item (pending or failed); false: an error was written.
func (s *Server) setOutgoingText(w http.ResponseWriter, id int64, text string) bool {
	text = strings.TrimSpace(text)
	if (text == "" && !s.outgoingHasFile(id)) || utf8.RuneCountInString(text) > maxOutgoingText {
		http.Error(w, "the message is empty or too long", http.StatusBadRequest)
		return false
	}
	res, err := s.Store.DB().Exec(`UPDATE outgoing SET text = ? WHERE id = ? AND status IN ('pending', 'failed')`, text, id)
	if n, _ := res.RowsAffected(); err != nil || n == 0 {
		http.Error(w, "no waiting message #"+strconv.FormatInt(id, 10)+": it was already sent or discarded, or never existed", http.StatusConflict)
		return false
	}
	s.publishOutgoing()
	return true
}

func (s *Server) discardOutgoing(w http.ResponseWriter, r *http.Request) {
	id, ok := outgoingID(w, r)
	if !ok {
		return
	}
	if s.dropOutgoing(w, id) {
		writeJSON(w, okReply)
	}
}

// dropOutgoing marks a still-waiting item discarded (it is never sent); false: an error was written.
func (s *Server) dropOutgoing(w http.ResponseWriter, id int64) bool {
	res, err := s.Store.DB().Exec(`UPDATE outgoing SET status = 'discarded', decided_at = ? WHERE id = ? AND status IN ('pending', 'failed')`, time.Now().UnixMilli(), id)
	if n, _ := res.RowsAffected(); err != nil || n == 0 {
		http.Error(w, "no waiting message #"+strconv.FormatInt(id, 10)+": it was already sent or discarded, or never existed", http.StatusConflict)
		return false
	}
	s.publishOutgoing()
	return true
}

// cliOutgoingDiscard / cliOutgoingEdit: POST /api/cli/outgoing/{oid}/discard and /edit {text} from the msg CLI.
// An agent can take back or rewrite what it queued while it still waits; neither ever sends.
func (s *Server) cliOutgoingDiscard(w http.ResponseWriter, r *http.Request) {
	if !s.cliAllowed(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if id, ok := outgoingID(w, r); ok && s.dropOutgoing(w, id) {
		writeJSON(w, okReply)
	}
}

func (s *Server) cliOutgoingEdit(w http.ResponseWriter, r *http.Request) {
	if !s.cliAllowed(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	id, ok := outgoingID(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
	var b struct{ Text, Note string }
	if err := readJSON(r, &b); err != nil {
		http.Error(w, "bad request: "+err.Error(), http.StatusBadRequest)
		return
	}
	if !s.setOutgoingText(w, id, b.Text) {
		return
	}
	if n := strings.TrimSpace(b.Note); n != "" {
		_, _ = s.Store.DB().Exec(`UPDATE outgoing SET note = ? WHERE id = ?`, n, id)
	}
	writeJSON(w, okReply)
}

// cliOutgoing: POST /api/cli/outgoing {chat, text, topic, replyTo, note, task, fileName, file (base64)}, or
// {email, subject, account, text, note, task} for a new email, from the
// msg CLI (cli_token.go). It only queues: nothing leaves until the user approves it in the app.
func (s *Server) cliOutgoing(w http.ResponseWriter, r *http.Request) {
	if !s.cliAllowed(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxFileBytes*4/3+1<<20) // the file comes base64-encoded
	var b struct {
		Chat, Text, ReplyTo, Note, Task, FileName string
		Email, Subject, Account                   string // a new email instead of a chat message
		File                                      []byte
		Topic                                     int
	}
	if err := readJSON(r, &b); err != nil {
		http.Error(w, "bad request: "+err.Error(), http.StatusBadRequest)
		return
	}
	b.Text = strings.TrimSpace(b.Text)
	if (b.Text == "" && len(b.File) == 0) || utf8.RuneCountInString(b.Text) > maxOutgoingText {
		http.Error(w, "the message is empty or too long", http.StatusBadRequest)
		return
	}
	if len(b.File) > maxFileBytes {
		http.Error(w, "the file is too large (50 MB at most)", http.StatusRequestEntityTooLarge)
		return
	}
	if b.Email != "" {
		s.queueEmail(w, b.Account, b.Email, b.Subject, b.Text, b.Note, b.Task, len(b.File) > 0 || b.ReplyTo != "" || b.Topic != 0 || b.Chat != "")
		return
	}
	var fileName, fileMime string
	var file any // NULL when there is none
	if len(b.File) > 0 {
		fileName = network.CleanFileName(b.FileName)
		fileMime = network.DetectFileMIME(fileName, "", b.File)
		if sniff := http.DetectContentType(b.File); isPhoto(sniff) {
			fileMime = sniff // trust the bytes over the name for pictures (they go out as photos)
		} else if isPhoto(fileMime) {
			fileMime = "application/octet-stream" // named like a picture but isn't one: send as a document
		}
		file = b.File
	}
	c, err := s.Store.Chat(b.Chat)
	if errors.Is(err, sql.ErrNoRows) {
		http.Error(w, "no such chat: "+b.Chat, http.StatusNotFound)
		return
	} else if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if b.ReplyTo != "" && !s.quotes(c.ID) {
		http.Error(w, "this chat's network ("+c.Network+") can't quote a message: send it without --reply", http.StatusBadRequest)
		return
	}
	if b.ReplyTo != "" {
		if _, err := s.Store.Message(c.ID, b.ReplyTo); err != nil {
			http.Error(w, "no such message to reply to in that chat: "+b.ReplyTo, http.StatusNotFound)
			return
		}
	}
	o := outgoingItem{ChatID: c.ID, Topic: b.Topic, ReplyTo: b.ReplyTo, Text: b.Text, Note: strings.TrimSpace(b.Note), Task: strings.TrimSpace(b.Task), CreatedAt: time.Now().UnixMilli(), Status: "pending",
		FileName: fileName, FileMime: fileMime, FileSize: int64(len(b.File))}
	err = s.Store.DB().QueryRow(`INSERT INTO outgoing (chat_id, topic, reply_to, text, note, task, created_at, file_name, file_mime, file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
		o.ChatID, o.Topic, o.ReplyTo, o.Text, o.Note, o.Task, o.CreatedAt, fileName, fileMime, file).Scan(&o.ID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.fillOutgoing(&o)
	s.publishOutgoing()
	writeJSON(w, o)
}

// outgoingEmailer finds a ready email account (network.Emailer) by its ID or its address.
func (s *Server) outgoingEmailer(account string) (network.Emailer, string, error) {
	for _, acc := range s.Accts.List() {
		gm, ok := acc.Client.(network.Emailer)
		if ok && (acc.ID == account || strings.EqualFold(acc.Client.Label(), account)) {
			return gm, acc.ID, nil
		}
	}
	return nil, "", errors.New("no ready email account " + account + " (msg accounts lists them)")
}

// queueEmail: the --email form of cliOutgoing. One plain-text email to one address, from one of my email accounts (network.Emailer).
func (s *Server) queueEmail(w http.ResponseWriter, account, to, subject, text, note, task string, hasExtras bool) {
	if hasExtras {
		http.Error(w, "a new email takes text only: no --file, --reply or --topic", http.StatusBadRequest)
		return
	}
	addr, err := mail.ParseAddress(strings.TrimSpace(to))
	if err != nil {
		http.Error(w, "not an email address: "+to, http.StatusBadRequest)
		return
	}
	subject = strings.TrimSpace(subject)
	if subject == "" || strings.ContainsAny(subject, "\r\n") || utf8.RuneCountInString(subject) > 300 {
		http.Error(w, "a new email needs a one-line --subject (300 characters at most)", http.StatusBadRequest)
		return
	}
	_, accID, err := s.outgoingEmailer(strings.TrimSpace(account))
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	o := outgoingItem{Account: accID, EmailTo: addr.Address, Subject: subject, Text: text, Note: strings.TrimSpace(note), Task: strings.TrimSpace(task), CreatedAt: time.Now().UnixMilli(), Status: "pending"}
	err = s.Store.DB().QueryRow(`INSERT INTO outgoing (chat_id, text, note, task, created_at, account, email_to, subject) VALUES ('', ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
		o.Text, o.Note, o.Task, o.CreatedAt, o.Account, o.EmailTo, o.Subject).Scan(&o.ID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.fillOutgoing(&o)
	s.publishOutgoing()
	writeJSON(w, o)
}

// quotes tells whether a chat's network can quote a message in a reply (not those implementing network.NoQuotes).
func (s *Server) quotes(chatID string) bool {
	_, err := clientOf[network.NoQuotes](s, chatID, "")
	return err != nil
}
