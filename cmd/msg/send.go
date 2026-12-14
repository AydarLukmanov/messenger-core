package main

// msg send: an agent proposes a message; the messenger server holds it in Outgoing until the user
// approves it in the app (outgoing.go). msg never sends by itself.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"messenger/network"
)

const maxSendFile = 50 << 20 // the server's limit (web/send_file.go)

func cmdSend(o opts) error {
	if o.vals["email"] != "" {
		return sendEmail(o)
	}
	if len(o.pos) == 0 {
		return errors.New("usage: msg send <chat> <text…>  (or - / nothing to read the text from stdin) [--file <path>] [--reply <ref>] [--topic N] [--note <why>] [--task <id>]")
	}
	c, err := findChat(o.pos[0])
	if err != nil {
		return err
	}
	var file []byte
	fileName := ""
	if p := o.vals["file"]; p != "" {
		st, err := os.Stat(p)
		if err != nil {
			return fmt.Errorf("--file: %v", err)
		}
		if !st.Mode().IsRegular() || st.Size() == 0 || st.Size() > maxSendFile {
			return fmt.Errorf("--file %s: must be a non-empty file of at most 50 MB", p)
		}
		if file, err = os.ReadFile(p); err != nil {
			return fmt.Errorf("--file: %v", err)
		}
		fileName = filepath.Base(p)
	}
	text := strings.Join(o.pos[1:], " ")
	if text == "-" || (text == "" && file == nil) {
		b, err := io.ReadAll(io.LimitReader(os.Stdin, 256<<10))
		if err != nil {
			return err
		}
		text = string(b)
	}
	text = strings.TrimSpace(text)
	if text == "" && file == nil {
		return errors.New("empty message")
	}
	var replyTo string
	if ref := o.vals["reply"]; ref != "" {
		chatID, id, err := parseRef(ref)
		if err != nil {
			return err
		}
		if chatID != c.ID {
			return fmt.Errorf("--reply %s is a message of another chat (%s), not %s", ref, chatID, c.ID)
		}
		replyTo = id
	}
	topic := 0
	if t := o.vals["topic"]; t != "" {
		if topic, err = strconv.Atoi(t); err != nil {
			return fmt.Errorf("--topic: %v", err)
		}
	}
	body := map[string]any{"chat": c.ID, "text": text, "topic": topic, "replyTo": replyTo, "note": o.vals["note"], "task": o.vals["task"]}
	if file != nil {
		body["file"], body["fileName"] = file, fileName // []byte is sent base64-encoded
	}
	rb, err := cliPost("/api/cli/outgoing", body, "not queued")
	if err != nil {
		return err
	}
	var out struct {
		ID    int64 `json:"id"`
		Parts int   `json:"parts"`
		Limit int   `json:"limit"`
	}
	_ = json.Unmarshal(rb, &out)
	if asJSON {
		os.Stdout.Write(rb)
		return nil
	}
	if file != nil {
		fmt.Printf("Attached %s (%d KB).\n", fileName, (len(file)+1023)/1024)
	}
	if out.Parts > 1 {
		fmt.Printf("Long text: %d characters, over %s's limit of %d, so it will go as %d messages (split between paragraphs).\n",
			network.TextLen(text), c.Network, out.Limit, out.Parts)
	}
	fmt.Printf("Queued #%d for %s (%s). Not sent yet: it waits in Messenger → Outgoing until the user approves it.\n", out.ID, c.Name, c.ID)
	return nil
}

// sendEmail: msg send --email <address> --subject <subject> --account <account id|address> <text…>
// queues a new email (no chat exists yet); like every msg send it waits for the user's approval.
func sendEmail(o opts) error {
	if o.vals["file"] != "" || o.vals["reply"] != "" || o.vals["topic"] != "" {
		return errors.New("a new email takes text only: no --file, --reply or --topic")
	}
	if o.vals["subject"] == "" || o.vals["account"] == "" {
		return errors.New("usage: msg send --email <address> --subject <subject> --account <account id|address of my email account> <text…> (or - for stdin)")
	}
	text := strings.Join(o.pos, " ")
	if text == "-" || text == "" {
		b, err := io.ReadAll(io.LimitReader(os.Stdin, 256<<10))
		if err != nil {
			return err
		}
		text = string(b)
	}
	if text = strings.TrimSpace(text); text == "" {
		return errors.New("empty message")
	}
	rb, err := cliPost("/api/cli/outgoing", map[string]any{"email": o.vals["email"], "subject": o.vals["subject"], "account": o.vals["account"],
		"text": text, "note": o.vals["note"], "task": o.vals["task"]}, "not queued")
	if err != nil {
		return err
	}
	if asJSON {
		os.Stdout.Write(rb)
		return nil
	}
	var out struct {
		ID   int64  `json:"id"`
		From string `json:"from"`
	}
	_ = json.Unmarshal(rb, &out)
	fmt.Printf("Queued #%d: new email from %s to %s. Not sent yet: it waits in Messenger → Outgoing until the user approves it.\n", out.ID, out.From, o.vals["email"])
	return nil
}

// cliPost sends body to the messenger server with data/cli-token and returns the answer (status 200 only).
func cliPost(path string, body any, fail string) ([]byte, error) {
	tok, err := os.ReadFile(filepath.Join(dataDir(), "cli-token"))
	if err != nil {
		return nil, errors.New("no data/cli-token: the messenger server creates it at startup (restart it after updating)")
	}
	js, _ := json.Marshal(body)
	req, _ := http.NewRequest("POST", serverURL()+path, bytes.NewReader(js))
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tok)))
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 2 * time.Minute}).Do(req)
	if err != nil {
		if strings.Contains(err.Error(), "operation not permitted") {
			return nil, fmt.Errorf("this sandbox blocks the connection to the messenger server at %s; run msg with network access", serverURL())
		}
		return nil, fmt.Errorf("the messenger server isn't reachable at %s (is it running? MESSENGER_URL overrides): %v", serverURL(), err)
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		return nil, errors.New("the messenger server refused data/cli-token (restart the server so it reads it)")
	case resp.StatusCode == http.StatusNotFound && strings.Contains(string(rb), "404 page not found"):
		return nil, errors.New("the messenger server is too old for this msg command: rebuild and restart it")
	case resp.StatusCode != http.StatusOK:
		return nil, fmt.Errorf("%s (%d): %s", fail, resp.StatusCode, strings.TrimSpace(string(rb)))
	}
	return rb, nil
}

// queuedID: the "#12" / "12" argument of msg discard / msg edit.
func queuedID(o opts, usage string) (int64, error) {
	if len(o.pos) == 0 {
		return 0, errors.New(usage)
	}
	id, err := strconv.ParseInt(strings.TrimPrefix(o.pos[0], "#"), 10, 64)
	if err != nil || id <= 0 {
		return 0, fmt.Errorf("%q is not a queued message number (msg outgoing lists them)", o.pos[0])
	}
	return id, nil
}

// cmdDiscard: msg discard <id>… takes back messages queued with msg send that still wait for approval.
func cmdDiscard(o opts) error {
	if len(o.pos) == 0 {
		return errors.New("usage: msg discard <id>…  (the #numbers from msg outgoing)")
	}
	for _, a := range o.pos {
		id, err := queuedID(opts{pos: []string{a}}, "")
		if err != nil {
			return err
		}
		if _, err := cliPost("/api/cli/outgoing/"+strconv.FormatInt(id, 10)+"/discard", map[string]any{}, "not discarded"); err != nil {
			return err
		}
		if !asJSON {
			fmt.Printf("Discarded #%d: it will not be sent.\n", id)
		}
	}
	if asJSON {
		fmt.Println(`{"ok":true}`)
	}
	return nil
}

// cmdEdit: msg edit <id> <text…> rewrites a queued message that still waits; it stays unsent until approved.
func cmdEdit(o opts) error {
	const usage = "usage: msg edit <id> <new text…>  (or - / nothing to read it from stdin) [--note <why>]"
	id, err := queuedID(o, usage)
	if err != nil {
		return err
	}
	text := strings.Join(o.pos[1:], " ")
	if text == "" || text == "-" {
		b, err := io.ReadAll(io.LimitReader(os.Stdin, 256<<10))
		if err != nil {
			return err
		}
		text = string(b)
	}
	if strings.TrimSpace(text) == "" {
		return errors.New("empty message (to drop it: msg discard " + strconv.FormatInt(id, 10) + ")")
	}
	if _, err := cliPost("/api/cli/outgoing/"+strconv.FormatInt(id, 10)+"/edit", map[string]any{"text": text, "note": o.vals["note"]}, "not changed"); err != nil {
		return err
	}
	if asJSON {
		fmt.Println(`{"ok":true}`)
		return nil
	}
	fmt.Printf("Rewrote #%d. Still not sent: it waits in Messenger → Outgoing until the user approves it.\n", id)
	return nil
}

type outRow struct {
	ID       int64  `json:"id"`
	Chat     string `json:"chat"`
	ChatName string `json:"chat_name"`
	Text     string `json:"text"`
	Note     string `json:"note,omitempty"`
	Task     string `json:"task,omitempty"`
	Status   string `json:"status"`
	Created  string `json:"created"`
	Decided  string `json:"decided,omitempty"`
	Error    string `json:"error,omitempty"`
	Ref      string `json:"ref,omitempty"`   // the sent message
	File     string `json:"file,omitempty"`  // attached file name
	Parts    int    `json:"parts,omitempty"` // > 1: goes as this many messages (too long for one)
	Limit    int    `json:"limit,omitempty"`
}

// cmdOutgoing lists queued messages and what became of them (read-only, from the DB).
func cmdOutgoing(o opts) error {
	where := `status IN ('pending', 'sending', 'failed')`
	if o.bools["all"] {
		where = "1"
	}
	rows, err := db.Query(`SELECT id, chat_id, text, note, task, status, created_at, decided_at, error, sent_id, file_name, email_to, account FROM outgoing WHERE `+where+` ORDER BY created_at DESC, id DESC LIMIT ?`, o.num("limit", 30))
	if err != nil {
		if strings.Contains(err.Error(), "no such table") {
			return errors.New("nothing queued yet (the messenger server is older than msg send: rebuild and restart it)")
		}
		return err
	}
	defer rows.Close()
	var list []outRow
	for rows.Next() {
		var r outRow
		var created, decided int64
		var sent, emailTo, account string
		if err := rows.Scan(&r.ID, &r.Chat, &r.Text, &r.Note, &r.Task, &r.Status, &created, &decided, &r.Error, &sent, &r.File, &emailTo, &account); err != nil {
			return err
		}
		r.Created = fmtTS(created / 1000)
		if decided > 0 {
			r.Decided = fmtTS(decided / 1000)
		}
		r.ChatName = r.Chat
		if emailTo != "" {
			r.ChatName = "new email to " + emailTo + " from " + account
		}
		if c := chatByID[r.Chat]; c != nil {
			r.ChatName = c.Name
			r.Parts, r.Limit = network.Parts(c.Network, r.Text, r.File != "")
			if sent != "" {
				r.Ref = "msg:" + c.Network + "/" + c.ID + "/" + sent
			}
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if asJSON {
		if list == nil {
			list = []outRow{}
		}
		return printJSON(list)
	}
	if len(list) == 0 {
		if o.bools["all"] {
			fmt.Println("Nothing was ever queued.")
		} else {
			fmt.Println("Nothing waiting for approval (msg outgoing --all for the history).")
		}
		return nil
	}
	for _, r := range list {
		st := r.Status
		if r.Decided != "" {
			st += " " + r.Decided
		}
		fmt.Printf("#%d  [%s]  → %s  (queued %s)\n", r.ID, st, r.ChatName, r.Created)
		fmt.Printf("    %s\n", short(strings.ReplaceAll(r.Text, "\n", " ⏎ "), 300))
		if r.File != "" {
			fmt.Printf("    file: %s\n", r.File)
		}
		if r.Parts > 1 {
			fmt.Printf("    long: %d characters, goes as %d messages (limit %d)\n", network.TextLen(r.Text), r.Parts, r.Limit)
		}
		if r.Note != "" {
			fmt.Printf("    note: %s\n", r.Note)
		}
		if r.Error != "" {
			fmt.Printf("    error: %s\n", r.Error)
		}
		if r.Ref != "" {
			fmt.Printf("    sent: %s\n", r.Ref)
		}
	}
	return nil
}
