// msg: read the messages that messenger stores (every network of the build), from any shell or agent.
// Read-only: it opens data/app.db with mode=ro and never touches sessions, tokens or .env.
// msg send only queues a message on the server (send.go); the user approves it in the app.
// The server doesn't have to run. Message refs (msg:<network>/<chat id>/<message id>) are the ones pm link uses.
package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	_ "github.com/mattn/go-sqlite3"
)

const usage = `msg — read my chats stored by messenger, and propose messages for the user to approve (DB: $MESSENGER_DATA/app.db, default ~/.messenger/data)

  msg accounts                          accounts and chat counts
  msg chats [text] [--net N] [--unread] [--archived] [--limit 30]
                                        chats, newest first; text matches the name or chat id
  msg read <chat> [--limit 40] [--before <msg-id|date>] [--since <date|7d>] [--topic N]
                                        messages of one chat, oldest first (the last --limit of them)
  msg search <words> [--chat <chat>] [--net N] [--from <sender>] [--since <date|7d>] [--limit 30]
                                        messages containing all the words (case-insensitive), newest first
  msg recent [--since 1d] [--net N] [--limit 50] [--mine]
                                        newest messages across all chats (default: not mine)
  msg show <ref> [--context 5]          one message in full, with --context messages around it
  msg files [chat] [--type pdf|photo|video|voice|document|<ext>] [--since <date|7d>] [--net N] [--from <sender>] [--limit 30]
                                        messages with attachments, newest first (stickers only with --type sticker)
  msg file <ref>... [--text [--layout]] [--pages [--max-pages 20]] [--out <dir>] [--no-download]
                                        save a message's attachment under its own name and print the path
                                        (default dir: $TMPDIR/msg-files/…); --text prints its text instead
                                        (txt/csv/json/ics, PDF, docx, xlsx, pptx; doc/rtf/odt/html via macOS textutil);
                                        PDF tables read better with --layout (columns separated by tabs).
                                        --pages renders PDF pages to PNGs and prints their paths: view them as images.
                                        Pictures: open the path with your image/file reading tool.
                                        Files never opened in the app are downloaded by the messenger server
                                        (it must be running, at $MESSENGER_URL or http://127.0.0.1:8787).

  msg send <chat> <text…> [--file <path>] [--reply <ref>] [--topic N] [--note <why>] [--task <pm id>]
                                        propose a message: it is NOT sent, it waits in Messenger → Outgoing
                                        until the user reads and approves it (text from stdin if omitted or -).
                                        --file attaches a picture (PNG/JPEG/WebP/GIF go as a photo) or any file
                                        (as a document, ≤50 MB); the text becomes its caption and may be empty.
                                        --note tells the user why / who asked; --reply quotes a message (its ref);
                                        Some networks can't quote: send without --reply there (msg send says so).
                                        A text over the network's length limit is sent as several messages cut
                                        between paragraphs (msg send says so).
                                        Needs the messenger server running.
  msg send --email <address> --subject <subject> --account <account id|my email address> <text…> [--note <why>] [--task <pm id>]
                                        propose a NEW email (no chat with them yet), plain text, from that email
                                        account (msg accounts lists them); it waits in Outgoing like any msg send and goes out on approval.
  msg outgoing [--all] [--limit 30]     queued messages still waiting (or failed); --all adds sent/discarded
  msg discard <id>…                     take back queued messages (the #numbers from msg outgoing): never sent
  msg edit <id> <new text…> [--note <why>]
                                        rewrite a queued message that still waits (text from stdin if omitted or -);
                                        it still needs the user's approval. To replace it with a different message
                                        (other chat / reply): msg discard <id>, then msg send.

  msg projects [chat] [--project P]     which of my pm projects I discuss in which chat (how often, a note),
                                        set in Messenger → Settings → Chat projects; grouped by project

  <chat>: a chat id (<account>:<id>, as msg chats prints it) or a unique part of its name.
  --net: a network (as msg accounts lists it), an account prefix (all accounts of that network) or one account id.
  Dates: 2026-11-20, "2026-11-20 14:00", or relative 3h / 2d / 1w.
  --json after any command prints JSON. Each message line ends with its ref:
  msg:<network>/<chat id>/<message id>  (pass it to msg show, or to pm link <task> <ref>).
`

type Chat struct {
	ID       string `json:"id"`
	Network  string `json:"network"`
	Account  string `json:"account"`
	Name     string `json:"name"`
	Group    bool   `json:"group,omitempty"`
	Unread   int    `json:"unread,omitempty"`
	Archived bool   `json:"archived,omitempty"`
	Last     string `json:"last"`
	LastText string `json:"last_text,omitempty"`
	lastTS   int64
}

type Msg struct {
	Ref      string `json:"ref"`
	Chat     string `json:"chat"`
	ChatName string `json:"chat_name"`
	ID       string `json:"id"`
	Time     string `json:"time"`
	From     string `json:"from"`
	FromMe   bool   `json:"from_me,omitempty"`
	Text     string `json:"text"`
	File     string `json:"file,omitempty"`
	ReplyTo  string `json:"reply_to,omitempty"`
	Topic    int    `json:"topic,omitempty"`
	Edited   bool   `json:"edited,omitempty"`
	ts       int64
}

var (
	db       *sql.DB
	asJSON   bool
	chatByID = map[string]*Chat{}
	allChats []*Chat
)

func main() {
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		if args[i] == "--json" {
			asJSON = true
			args = append(args[:i], args[i+1:]...)
			i--
		}
	}
	if len(args) == 0 || args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		fmt.Print(usage)
		return
	}
	if err := run(args[0], args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "msg:", err)
		os.Exit(1)
	}
}

func dataDir() string {
	if d := os.Getenv("MESSENGER_DATA"); d != "" {
		return d
	}
	if h := os.Getenv("MESSENGER_HOME"); h != "" {
		return filepath.Join(h, "data")
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".messenger", "data")
}

func open() error {
	p := filepath.Join(dataDir(), "app.db")
	if _, err := os.Stat(p); err != nil {
		return fmt.Errorf("no message DB at %s (set MESSENGER_DATA)", p)
	}
	var err error
	db, err = sql.Open("sqlite3", "file:"+p+"?mode=ro&_busy_timeout=5000")
	if err != nil {
		return err
	}
	rows, err := db.Query(`SELECT id, network, name, is_group, unread, archived, last_ts, last_text FROM chats`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		c := &Chat{}
		var g, a int
		if err := rows.Scan(&c.ID, &c.Network, &c.Name, &g, &c.Unread, &a, &c.lastTS, &c.LastText); err != nil {
			return err
		}
		c.Group, c.Archived = g != 0, a != 0
		c.Account, _, _ = strings.Cut(c.ID, ":")
		c.Last = fmtTS(c.lastTS)
		if c.Name == "" {
			c.Name = c.ID
		}
		chatByID[c.ID] = c
		allChats = append(allChats, c)
	}
	sort.Slice(allChats, func(i, j int) bool { return allChats[i].lastTS > allChats[j].lastTS })
	return rows.Err()
}

// flags: --name value, or --bool
type opts struct {
	pos   []string
	vals  map[string]string
	bools map[string]bool
}

func parse(args []string, valued ...string) (opts, error) {
	o := opts{vals: map[string]string{}, bools: map[string]bool{}}
	isVal := map[string]bool{}
	for _, v := range valued {
		isVal[v] = true
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if strings.HasPrefix(a, "--") && len(a) > 2 {
			k, v, has := strings.Cut(a[2:], "=")
			if isVal[k] {
				if !has {
					if i+1 >= len(args) {
						return o, fmt.Errorf("--%s needs a value", k)
					}
					i++
					v = args[i]
				}
				o.vals[k] = v
			} else {
				o.bools[k] = true
			}
			continue
		}
		o.pos = append(o.pos, a)
	}
	return o, nil
}

func (o opts) num(k string, def int) int {
	if v, ok := o.vals[k]; ok {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return def
}

func run(cmd string, args []string) error {
	o, err := parse(args, "net", "limit", "before", "since", "topic", "chat", "from", "context", "out", "type", "max-pages", "reply", "note", "task", "project", "file", "email", "subject", "account")
	if err != nil {
		return err
	}
	for k := range o.bools {
		switch k {
		case "unread", "archived", "mine", "all", "text", "no-download", "pages", "layout":
		default:
			return fmt.Errorf("unknown flag --%s (msg help)", k)
		}
	}
	if err := open(); err != nil {
		return err
	}
	switch cmd {
	case "accounts":
		return cmdAccounts()
	case "chats":
		return cmdChats(o)
	case "read":
		return cmdRead(o)
	case "search":
		return cmdSearch(o)
	case "recent":
		return cmdRecent(o)
	case "show":
		return cmdShow(o)
	case "file", "get", "download":
		return cmdFile(o)
	case "files", "attachments":
		return cmdFiles(o)
	case "send":
		return cmdSend(o)
	case "outgoing", "queue":
		return cmdOutgoing(o)
	case "discard", "unqueue":
		return cmdDiscard(o)
	case "edit":
		return cmdEdit(o)
	case "projects":
		return cmdProjects(o)
	}
	return fmt.Errorf("unknown command %q (msg help)", cmd)
}

// netMatch: --net <network> / <account prefix> (all accounts of that network) or one account id.
func netMatch(c *Chat, net string) bool {
	if net == "" {
		return true
	}
	net = strings.ToLower(net)
	return c.Network == net || c.Account == net || strings.TrimRight(c.Account, "0123456789") == net
}

func cmdAccounts() error {
	type acct struct {
		Account string `json:"account"`
		Network string `json:"network"`
		Chats   int    `json:"chats"`
		Unread  int    `json:"unread_chats"`
		Last    string `json:"last"`
		lastTS  int64
	}
	m := map[string]*acct{}
	var out []*acct
	for _, c := range allChats {
		a := m[c.Account]
		if a == nil {
			a = &acct{Account: c.Account, Network: c.Network}
			m[c.Account] = a
			out = append(out, a)
		}
		a.Chats++
		if c.Unread > 0 {
			a.Unread++
		}
		if c.lastTS > a.lastTS {
			a.lastTS, a.Last = c.lastTS, c.Last
		}
	}
	if asJSON {
		return printJSON(out)
	}
	for _, a := range out {
		fmt.Printf("%-5s %-9s %4d chats  %3d unread  last %s\n", a.Account, a.Network, a.Chats, a.Unread, a.Last)
	}
	return nil
}

func cmdChats(o opts) error {
	q := strings.ToLower(strings.Join(o.pos, " "))
	limit := o.num("limit", 30)
	var out []*Chat
	for _, c := range allChats {
		if !netMatch(c, o.vals["net"]) || (o.bools["unread"] && c.Unread == 0) || (o.bools["archived"] && !c.Archived) {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(c.Name), q) && !strings.Contains(strings.ToLower(c.ID), q) {
			continue
		}
		out = append(out, c)
		if len(out) >= limit {
			break
		}
	}
	if asJSON {
		return printJSON(out)
	}
	for _, c := range out {
		flags := ""
		if c.Unread > 0 {
			flags += fmt.Sprintf(" [%d unread]", c.Unread)
		}
		if c.Archived {
			flags += " [archived]"
		}
		if c.Group {
			flags += " [group]"
		}
		fmt.Printf("%s  %-9s %s%s\n    id %s · %s\n", c.Last, c.Network, c.Name, flags, c.ID, short(c.LastText, 100))
	}
	if len(out) == 0 {
		fmt.Println("(no chats)")
	}
	return nil
}

// findChat: exact id, else a unique case-insensitive part of the name.
func findChat(s string) (*Chat, error) {
	if c := chatByID[s]; c != nil {
		return c, nil
	}
	q := strings.ToLower(s)
	var hits []*Chat
	for _, c := range allChats {
		n := strings.ToLower(c.Name)
		if n == q {
			return c, nil
		}
		if strings.Contains(n, q) || strings.Contains(strings.ToLower(c.ID), q) {
			hits = append(hits, c)
		}
	}
	switch len(hits) {
	case 0:
		return nil, fmt.Errorf("no chat matches %q (msg chats <text>)", s)
	case 1:
		return hits[0], nil
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%d chats match %q; use the id:", len(hits), s)
	for i, c := range hits {
		if i == 15 {
			b.WriteString("\n  …")
			break
		}
		fmt.Fprintf(&b, "\n  %s  %s (%s, last %s)", c.ID, c.Name, c.Network, c.Last)
	}
	return nil, errors.New(b.String())
}

const msgCols = `chat_id, id, sender, from_me, text, ts, media, mime, file_name, reply_sender, reply_text, topic, edited`

func scanMsgs(rows *sql.Rows) ([]*Msg, error) {
	defer rows.Close()
	var out []*Msg
	for rows.Next() {
		m := &Msg{}
		var fromMe, edited int
		var media, mime, fileName, replySender, replyText string
		if err := rows.Scan(&m.Chat, &m.ID, &m.From, &fromMe, &m.Text, &m.ts, &media, &mime, &fileName, &replySender, &replyText, &m.Topic, &edited); err != nil {
			return nil, err
		}
		m.FromMe, m.Edited = fromMe != 0, edited != 0
		c := chatByID[m.Chat]
		net := ""
		if c != nil {
			m.ChatName, net = c.Name, c.Network
		}
		if m.FromMe {
			m.From = "me"
		} else if m.From == "" {
			m.From = m.ChatName
		}
		if media != "" || fileName != "" {
			kind := mime
			if kind == "" {
				kind = media
			}
			m.File = strings.TrimSpace(kind + " " + fileName)
		}
		if replyText != "" || replySender != "" {
			m.ReplyTo = strings.TrimSpace(replySender + ": " + short(replyText, 80))
		}
		m.Time = fmtTS(m.ts)
		m.Ref = "msg:" + net + "/" + m.Chat + "/" + m.ID
		out = append(out, m)
	}
	return out, rows.Err()
}

func cmdRead(o opts) error {
	if len(o.pos) == 0 {
		return errors.New("usage: msg read <chat> [--limit 40] [--before <msg-id|date>] [--since <date>]")
	}
	c, err := findChat(strings.Join(o.pos, " "))
	if err != nil {
		return err
	}
	where, args := "chat_id = ?", []any{c.ID}
	if t, ok := o.vals["topic"]; ok {
		where += " AND topic = ?"
		args = append(args, t)
	}
	if s, ok := o.vals["since"]; ok {
		ts, err := parseWhen(s)
		if err != nil {
			return err
		}
		where += " AND ts >= ?"
		args = append(args, ts)
	}
	if b, ok := o.vals["before"]; ok {
		var ts int64
		if db.QueryRow(`SELECT ts FROM messages WHERE chat_id = ? AND id = ?`, c.ID, b).Scan(&ts) != nil {
			if ts, err = parseWhen(b); err != nil {
				return fmt.Errorf("--before: not a message id of this chat nor a date: %q", b)
			}
		}
		where += " AND ts < ?"
		args = append(args, ts)
	}
	args = append(args, o.num("limit", 40))
	rows, err := db.Query(`SELECT * FROM (SELECT `+msgCols+` FROM messages WHERE `+where+` ORDER BY ts DESC, id DESC LIMIT ?) ORDER BY ts, id`, args...)
	if err != nil {
		return err
	}
	ms, err := scanMsgs(rows)
	if err != nil {
		return err
	}
	if asJSON {
		return printJSON(map[string]any{"chat": c, "messages": ms})
	}
	fmt.Printf("# %s  (%s, id %s)\n", c.Name, c.Network, c.ID)
	if len(ms) == 0 {
		fmt.Println("(no messages stored)")
	}
	for _, m := range ms {
		printMsg(m, false)
	}
	if len(ms) > 0 {
		fmt.Printf("(older: msg read %s --before %s)\n", c.ID, shellQuote(ms[0].ID))
	}
	return nil
}

// filtered scan in Go: SQLite LIKE only folds ASCII case, and many chats aren't in English.
func cmdSearch(o opts) error {
	if len(o.pos) == 0 {
		return errors.New("usage: msg search <words> [--chat <chat>] [--net N] [--from <sender>] [--since <date>]")
	}
	words := strings.Fields(strings.ToLower(strings.Join(o.pos, " ")))
	return scan(o, o.num("limit", 30), func(m *Msg) bool {
		t := strings.ToLower(m.Text + " " + m.File)
		for _, w := range words {
			if !strings.Contains(t, w) {
				return false
			}
		}
		return true
	})
}

func cmdRecent(o opts) error {
	if _, ok := o.vals["since"]; !ok {
		o.vals["since"] = "1d"
	}
	mine := o.bools["mine"]
	return scan(o, o.num("limit", 50), func(m *Msg) bool { return mine || !m.FromMe })
}

func scan(o opts, limit int, keep func(*Msg) bool) error {
	where, args := "1=1", []any{}
	if s, ok := o.vals["chat"]; ok {
		c, err := findChat(s)
		if err != nil {
			return err
		}
		where += " AND chat_id = ?"
		args = append(args, c.ID)
	}
	if s, ok := o.vals["since"]; ok {
		ts, err := parseWhen(s)
		if err != nil {
			return err
		}
		where += " AND ts >= ?"
		args = append(args, ts)
	}
	rows, err := db.Query(`SELECT `+msgCols+` FROM messages WHERE `+where+` ORDER BY ts DESC, id DESC`, args...)
	if err != nil {
		return err
	}
	all, err := scanMsgs(rows)
	if err != nil {
		return err
	}
	from := strings.ToLower(o.vals["from"])
	var out []*Msg
	for _, m := range all {
		c := chatByID[m.Chat]
		if c != nil && !netMatch(c, o.vals["net"]) {
			continue
		}
		if c == nil && o.vals["net"] != "" {
			continue
		}
		if from != "" && !strings.Contains(strings.ToLower(m.From), from) {
			continue
		}
		if !keep(m) {
			continue
		}
		out = append(out, m)
		if len(out) >= limit {
			break
		}
	}
	if asJSON {
		return printJSON(out)
	}
	if len(out) == 0 {
		fmt.Println("(nothing found)")
	}
	for _, m := range out {
		printMsg(m, true)
	}
	return nil
}

func cmdShow(o opts) error {
	if len(o.pos) != 1 {
		return errors.New("usage: msg show <msg:network/chat/id> [--context 5]")
	}
	chatID, id, err := parseRef(o.pos[0])
	if err != nil {
		return err
	}
	rows, err := db.Query(`SELECT `+msgCols+` FROM messages WHERE chat_id = ? AND id = ?`, chatID, id)
	if err != nil {
		return err
	}
	ms, err := scanMsgs(rows)
	if err != nil {
		return err
	}
	if len(ms) == 0 {
		return fmt.Errorf("no message %s in chat %s", id, chatID)
	}
	m := ms[0]
	n := 5
	if v, ok := o.vals["context"]; ok {
		n, _ = strconv.Atoi(v)
	}
	var before, after []*Msg
	if n > 0 {
		r1, err := db.Query(`SELECT * FROM (SELECT `+msgCols+` FROM messages WHERE chat_id = ? AND topic = ? AND (ts < ? OR (ts = ? AND id < ?)) ORDER BY ts DESC, id DESC LIMIT ?) ORDER BY ts, id`, chatID, m.Topic, m.ts, m.ts, m.ID, n)
		if err != nil {
			return err
		}
		if before, err = scanMsgs(r1); err != nil {
			return err
		}
		r2, err := db.Query(`SELECT `+msgCols+` FROM messages WHERE chat_id = ? AND topic = ? AND (ts > ? OR (ts = ? AND id > ?)) ORDER BY ts, id LIMIT ?`, chatID, m.Topic, m.ts, m.ts, m.ID, n)
		if err != nil {
			return err
		}
		if after, err = scanMsgs(r2); err != nil {
			return err
		}
	}
	if asJSON {
		return printJSON(map[string]any{"message": m, "before": before, "after": after})
	}
	fmt.Printf("# %s  (%s)\n", m.ChatName, m.Chat)
	for _, x := range before {
		printMsg(x, false)
	}
	fmt.Println(">>>")
	printMsg(m, false)
	fmt.Println("<<<")
	for _, x := range after {
		printMsg(x, false)
	}
	return nil
}

// msg:<network>/<chat id>/<message id>; chat ids have no '/', message ids (email Message-IDs) may.
func parseRef(ref string) (chatID, id string, err error) {
	rest, ok := strings.CutPrefix(ref, "msg:")
	if !ok {
		return "", "", fmt.Errorf("not a message ref: %q (want msg:<network>/<chat id>/<message id>)", ref)
	}
	_, rest, ok1 := strings.Cut(rest, "/")
	chatID, id, ok2 := strings.Cut(rest, "/")
	if !ok1 || !ok2 || chatID == "" || id == "" {
		return "", "", fmt.Errorf("bad message ref: %q", ref)
	}
	return chatID, id, nil
}

func printMsg(m *Msg, withChat bool) {
	head := m.Time + "  " + m.From
	if withChat && m.ChatName != "" && m.ChatName != m.From {
		head += "  in " + m.ChatName
	}
	if m.Edited {
		head += " (edited)"
	}
	fmt.Println(head)
	if m.ReplyTo != "" {
		fmt.Println("    ↪ " + m.ReplyTo)
	}
	text := strings.TrimSpace(m.Text)
	if withChat {
		text = short(text, 400)
	}
	for _, l := range strings.Split(text, "\n") {
		if strings.TrimSpace(l) != "" {
			fmt.Println("    " + l)
		}
	}
	if m.File != "" {
		fmt.Println("    [file: " + m.File + "]  (msg file <ref> to get it)")
	}
	fmt.Println("    " + m.Ref)
}

func parseWhen(s string) (int64, error) {
	s = strings.TrimSpace(s)
	if len(s) >= 2 {
		if n, err := strconv.Atoi(s[:len(s)-1]); err == nil {
			unit := map[byte]time.Duration{'m': time.Minute, 'h': time.Hour, 'd': 24 * time.Hour, 'w': 7 * 24 * time.Hour}[s[len(s)-1]]
			if unit > 0 {
				return time.Now().Add(-time.Duration(n) * unit).Unix(), nil
			}
		}
	}
	for _, f := range []string{"2006-01-02 15:04", "2006-01-02T15:04", "2006-01-02"} {
		if t, err := time.ParseInLocation(f, s, time.Local); err == nil {
			return t.Unix(), nil
		}
	}
	return 0, fmt.Errorf("bad date %q (2026-11-20, \"2026-11-20 14:00\", 3h, 2d, 1w)", s)
}

func fmtTS(ts int64) string {
	if ts <= 0 {
		return "-"
	}
	if ts > 1e12 { // milliseconds
		ts /= 1000
	}
	return time.Unix(ts, 0).Format("2006-01-02 15:04")
}

func short(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)
	return string(r[:n]) + "…"
}

func shellQuote(s string) string {
	if strings.ContainsAny(s, ` '"<>$;&|()`) {
		return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
	}
	return s
}

func printJSON(v any) error {
	e := json.NewEncoder(os.Stdout)
	e.SetIndent("", "  ")
	e.SetEscapeHTML(false)
	return e.Encode(v)
}
