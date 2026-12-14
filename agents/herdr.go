package agents

// herdr-core integration: the Agents view talks to herdr-core (hc, https://github.com/herdrdev/herdr-core),
// the terminal runtime behind Herdr.app, through its unix socket: JSON-RPC 2.0, one message per line
// ("plain mode"), or binary frames after hello {framed: true} for live terminal streams (attach).
// Wire format: schema/README.md in the herdr-core repo; methods: `hc schema`.
//
// The routes sit behind the app login like every other /api route (decision: full control from every
// host, behind the app login). POSTs also need the X-Messenger header, which
// a plain cross-site form or <img> can't send; the attach WebSocket is same-origin only.

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"messenger/store"
)

// Handler serves the /api/herdr/* HTTP and WebSocket endpoints.
type Handler struct {
	Herdr             *Herdr
	Store             *store.Store
	RecordAgentAction func(r *http.Request, method string, params, result json.RawMessage)
	AppendInteraction func(it *store.Interaction)
	DeviceOf          func(r *http.Request) string
	PlaceProjectRun   func(labels map[string]string, cwd, machine string, task int64, terms []Term)
	OnTaskResume      func(ctx context.Context, task int64, sess AgentSession) error
}

// RegisterRoutes mounts the /api/herdr/* endpoints on mux.
func (h *Handler) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/herdr/call", h.HerdrCall)
	mux.HandleFunc("POST /api/herdr/open", h.HerdrOpen)
	mux.HandleFunc("GET /api/herdr/attach", h.HerdrAttach)
	mux.HandleFunc("GET /api/herdr/events", h.HerdrEvents)
	mux.HandleFunc("GET /api/herdr/transcript", h.HerdrTranscript)
	mux.HandleFunc("GET /api/herdr/file", h.HerdrFile)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func readJSON(r *http.Request, v any) error { return json.NewDecoder(r.Body).Decode(v) }

func deviceOf(r *http.Request) string {
	ua := r.UserAgent()
	d := "desktop"
	switch {
	case strings.Contains(ua, "iPad"):
		d = "tablet"
	case strings.Contains(ua, "iPhone") || strings.Contains(ua, "Android") && strings.Contains(ua, "Mobile"):
		d = "phone"
	case strings.Contains(ua, "Android"):
		d = "tablet"
	}
	host := r.Host
	via := "public"
	switch {
	case strings.HasPrefix(host, "127.0.0.1") || strings.HasPrefix(host, "localhost") || strings.HasPrefix(host, "[::1]"):
		via = "local"
	case strings.Contains(host, ".ts.net"):
		via = "tailnet"
	}
	return d + " · " + via
}

type Herdr struct {
	sock     string
	mu       sync.Mutex
	attached map[string]int       // terminal address -> active browser attach count
	ephem    map[string]ephemTerm // ephemeral resumed terminals (sessions.go)
}

// NewHerdr finds the herdr-core socket: HERDR_CORE_SOCKET, else
// $XDG_STATE_HOME (~/.local/state)/herdr-core/<session>/<session>.sock with session HC_SESSION or "default".
func NewHerdr() *Herdr {
	if s := os.Getenv("HERDR_CORE_SOCKET"); s != "" {
		return &Herdr{sock: s}
	}
	state := os.Getenv("XDG_STATE_HOME")
	if state == "" {
		home, _ := os.UserHomeDir()
		state = filepath.Join(home, ".local/state")
	}
	session := os.Getenv("HC_SESSION")
	if session == "" {
		session = "default"
	}
	return &Herdr{sock: filepath.Join(state, "herdr-core", session, session+".sock")}
}

// herdrMethods are the herdr-core methods the UI may call through /api/herdr/call. Left out on purpose:
// server.stop/restart, machine.add/rm/rename/connect/exec, file.*, doc.set, terminal.keep/wait,
// hello, and terminal.attach / events.subscribe (only through their own routes below).
var herdrMethods = map[string]bool{
	"server.status": true, "templates.list": true, "machine.list": true, "doc.get": true,
	"terminal.list": true, "terminal.get": true, "terminal.read": true,
	"terminal.run": true, "terminal.send": true, "terminal.keys": true, "terminal.interrupt": true,
	"terminal.kill": true, "terminal.rm": true, "terminal.label": true, "terminal.put": true,
}

func herdrAllowed(method string) bool { return herdrMethods[method] }

// HerdrErr is the error the UI gets as {"error": {code, message}}; code is herdr-core's stable
// data.kind (not_found, unavailable, ...) or server_not_running / socket / bad_json from here.
type HerdrErr struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *HerdrErr) Error() string {
	if e == nil {
		return ""
	}
	return e.Code + ": " + e.Message
}

type HerdrResp struct {
	Result json.RawMessage `json:"result,omitempty"`
	Error  *HerdrErr       `json:"error,omitempty"`
}

// rpcError is a JSON-RPC 2.0 error as herdr-core sends it.
type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    struct {
		Kind string `json:"kind"`
		Hint string `json:"hint"`
	} `json:"data"`
}

func (e *rpcError) toHerdr() *HerdrErr {
	msg := e.Message
	if e.Data.Hint != "" {
		msg += " (" + e.Data.Hint + ")"
	}
	kind := e.Data.Kind
	if kind == "" {
		kind = strconv.Itoa(e.Code)
	}
	return &HerdrErr{kind, msg}
}

var errHerdrDown = &HerdrErr{"server_not_running", "herdr-core is not running on this Mac (open Herdr.app, or run `hc server start`)"}

var herdrSeq atomic.Int64

func (h *Herdr) dial() (net.Conn, *HerdrErr) {
	c, err := net.DialTimeout("unix", h.sock, 2*time.Second)
	if err != nil {
		return nil, errHerdrDown
	}
	return c, nil
}

// Call sends one request in plain mode and returns its response.
func (h *Herdr) Call(method string, params any) HerdrResp {
	if params == nil {
		params = map[string]any{}
	}
	c, herr := h.dial()
	if herr != nil {
		return HerdrResp{Error: herr}
	}
	defer c.Close()
	// terminal.run with a template waits up to 60 s for the agent to be ready
	_ = c.SetDeadline(time.Now().Add(90 * time.Second))
	id := herdrSeq.Add(1)
	req, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	if _, err := c.Write(append(req, '\n')); err != nil {
		return HerdrResp{Error: &HerdrErr{"socket", err.Error()}}
	}
	rd := bufio.NewReaderSize(c, 1<<20)
	for {
		line, err := rd.ReadBytes('\n')
		if err != nil && len(line) == 0 {
			return HerdrResp{Error: &HerdrErr{"socket", err.Error()}}
		}
		var r struct {
			ID     json.RawMessage `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *rpcError       `json:"error"`
		}
		if err := json.Unmarshal(line, &r); err != nil {
			return HerdrResp{Error: &HerdrErr{"bad_json", err.Error()}}
		}
		if string(r.ID) != strconv.FormatInt(id, 10) {
			continue // a notification
		}
		if r.Error != nil {
			return HerdrResp{Error: r.Error.toHerdr()}
		}
		return HerdrResp{Result: r.Result}
	}
}

// HerdrCSRF verifies the X-Messenger header to protect state-changing agent/project endpoints from CSRF.
func HerdrCSRF(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("X-Messenger") != "1" {
		http.Error(w, "missing X-Messenger header", http.StatusForbidden)
		return false
	}
	return true
}

// HerdrCall handles POST /api/herdr/call {method, params} → {result} | {error: {code, message}}.
func (h *Handler) HerdrCall(w http.ResponseWriter, r *http.Request) {
	if !HerdrCSRF(w, r) {
		return
	}
	var body struct {
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	if err := readJSON(r, &body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if !herdrAllowed(body.Method) {
		http.Error(w, "method not allowed: "+body.Method, http.StatusForbidden)
		return
	}
	var params any = map[string]any{}
	if len(body.Params) > 0 && string(body.Params) != "null" {
		params = body.Params
	}
	resp := h.Herdr.Call(body.Method, params)
	if resp.Error == nil && h.RecordAgentAction != nil {
		h.RecordAgentAction(r, body.Method, body.Params, resp.Result)
	}
	writeJSON(w, resp)
}

// HerdrEvents handles GET /api/herdr/events: Server-Sent Events. First "event: snapshot" with {seq, terminals},
// then one "data:" line per herdr-core notification ({method: event|heartbeat|missed, params}); "event: down"
// when herdr-core isn't running or goes away.
func (h *Handler) HerdrEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	down := func(msg string) {
		b, _ := json.Marshal(map[string]string{"message": msg})
		fmt.Fprintf(w, "event: down\ndata: %s\n\n", b)
		flusher.Flush()
	}
	c, herr := h.Herdr.dial()
	if herr != nil {
		down(herr.Message)
		return
	}
	defer c.Close()
	req, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "events.subscribe", "params": map[string]any{}})
	if _, err := c.Write(append(req, '\n')); err != nil {
		down(err.Error())
		return
	}
	lines := make(chan []byte)
	go func() {
		defer close(lines)
		rd := bufio.NewReaderSize(c, 1<<20)
		for {
			l, err := rd.ReadBytes('\n')
			if len(l) > 1 {
				select {
				case lines <- l[:len(l)-1]:
				case <-r.Context().Done():
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	go func() { <-r.Context().Done(); c.Close() }()
	fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()
	first := true
	ping := time.NewTicker(25 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case l, ok := <-lines:
			if !ok {
				down("herdr-core closed the connection")
				return
			}
			if first {
				first = false
				var rep struct {
					Result json.RawMessage `json:"result"`
					Error  *rpcError       `json:"error"`
				}
				if json.Unmarshal(l, &rep) != nil || rep.Error != nil || rep.Result == nil {
					msg := "events.subscribe failed"
					if rep.Error != nil {
						msg = rep.Error.toHerdr().Message
					}
					down(msg)
					return
				}
				fmt.Fprintf(w, "event: snapshot\ndata: %s\n\n", rep.Result)
			} else {
				fmt.Fprintf(w, "data: %s\n\n", l)
			}
			flusher.Flush()
		case <-ping.C:
			fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

// ---------- attach: a live terminal over a WebSocket ----------

// Frame kinds of herdr-core's framed mode: [channel u32 LE][kind u8][len u32 LE][payload].
const (
	hcData   = 0
	hcCredit = 1
	hcClose  = 2
	hcResize = 3
)

type hcFramed struct {
	c  net.Conn
	rd *bufio.Reader
	mu sync.Mutex // writes
}

func (f *hcFramed) send(ch uint32, kind byte, payload []byte) error {
	b := make([]byte, 9+len(payload))
	binary.LittleEndian.PutUint32(b[0:4], ch)
	b[4] = kind
	binary.LittleEndian.PutUint32(b[5:9], uint32(len(payload)))
	copy(b[9:], payload)
	f.mu.Lock()
	defer f.mu.Unlock()
	_, err := f.c.Write(b)
	return err
}

func (f *hcFramed) read() (ch uint32, kind byte, payload []byte, err error) {
	var h [9]byte
	if _, err = io.ReadFull(f.rd, h[:]); err != nil {
		return
	}
	ch, kind = binary.LittleEndian.Uint32(h[0:4]), h[4]
	n := binary.LittleEndian.Uint32(h[5:9])
	if n > 16<<20 {
		return 0, 0, nil, fmt.Errorf("frame of %d bytes", n)
	}
	payload = make([]byte, n)
	_, err = io.ReadFull(f.rd, payload)
	return
}

func resizePayload(cols, rows int) []byte {
	b := make([]byte, 4)
	binary.LittleEndian.PutUint16(b[0:2], uint16(cols))
	binary.LittleEndian.PutUint16(b[2:4], uint16(rows))
	return b
}

// attach opens a framed connection and attaches to terminal t, with history lines of scrollback first.
// When reqCols/reqRows are given (mobile auto-fit), it attaches at that size; otherwise it uses the
// terminal's current size so a desktop viewer doesn't resize it for Herdr.app.
func (h *Herdr) attach(t string, history, reqCols, reqRows int) (f *hcFramed, ch uint32, cols, rows int, herr *HerdrErr) {
	got := h.Call("terminal.get", map[string]any{"terminal": t})
	if got.Error != nil {
		return nil, 0, 0, 0, got.Error
	}
	var term struct {
		Cols  int    `json:"cols"`
		Rows  int    `json:"rows"`
		State string `json:"state"`
	}
	_ = json.Unmarshal(got.Result, &term)
	if term.State != "live" {
		return nil, 0, 0, 0, &HerdrErr{"finished", t + " has finished"}
	}
	cols, rows = max(term.Cols, 20), max(term.Rows, 5)
	resized := false
	if reqCols >= 20 && reqCols < 1000 && reqRows >= 5 && reqRows < 500 && (reqCols != cols || reqRows != rows) {
		cols, rows, resized = reqCols, reqRows, true
	}
	c, herr := h.dial()
	if herr != nil {
		return nil, 0, 0, 0, herr
	}
	fail := func(e *HerdrErr) (*hcFramed, uint32, int, int, *HerdrErr) { c.Close(); return nil, 0, 0, 0, e }
	_ = c.SetDeadline(time.Now().Add(15 * time.Second))
	hello, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 0, "method": "hello", "params": map[string]any{"generation": 1, "framed": true}})
	if _, err := c.Write(append(hello, '\n')); err != nil {
		return fail(&HerdrErr{"socket", err.Error()})
	}
	f = &hcFramed{c: c, rd: bufio.NewReaderSize(c, 64<<10)}
	hl, err := f.rd.ReadBytes('\n') // hello's reply, still a plain line
	if err != nil {
		return fail(&HerdrErr{"socket", err.Error()})
	}
	var hrep struct {
		Error *rpcError `json:"error"`
	}
	if json.Unmarshal(hl, &hrep) != nil {
		return fail(&HerdrErr{"bad_json", "hello: bad reply"})
	}
	if hrep.Error != nil {
		return fail(hrep.Error.toHerdr())
	}
	req, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "terminal.attach",
		"params": map[string]any{"terminal": t, "cols": cols, "rows": rows, "history": history}})
	if err := f.send(0, hcData, req); err != nil {
		return fail(&HerdrErr{"socket", err.Error()})
	}
	for {
		fch, kind, p, err := f.read()
		if err != nil {
			return fail(&HerdrErr{"socket", err.Error()})
		}
		if fch != 0 || kind != hcData {
			continue // stream bytes can't come before the reply; ignore anything else
		}
		var rep struct {
			ID     *int `json:"id"`
			Result *struct {
				Channel uint32 `json:"channel"`
			} `json:"result"`
			Error *rpcError `json:"error"`
		}
		if json.Unmarshal(p, &rep) != nil || rep.ID == nil || *rep.ID != 1 {
			continue
		}
		if rep.Error != nil {
			return fail(rep.Error.toHerdr())
		}
		if rep.Result == nil {
			return fail(&HerdrErr{"bad_json", "attach: no channel"})
		}
		_ = c.SetDeadline(time.Time{})
		if resized {
			_ = f.send(rep.Result.Channel, hcResize, resizePayload(cols, rows))
		}
		return f, rep.Result.Channel, cols, rows, nil
	}
}

// HerdrAttach handles GET /api/herdr/attach?t=<terminal>&history=N (WebSocket, same origin only).
// Server → browser: a text message {"type":"attached",terminal,cols,rows} first, then binary messages
// with the terminal's output (first paint, then live bytes), and {"type":"closed",reason} at the end.
// Browser → server: binary = keys/paste bytes; text {"type":"resize",cols,rows} sets the size;
// text {"type":"hold","key":" "} repeats key every 30 ms here (a held key's auto-repeat, for
// Claude Code's hold-Space dictation) until {"type":"hold","key":""}, or 3 s without another
// "hold" (the browser resends it each second), so a phone's network jitter can't break the repeat.
func (h *Handler) HerdrAttach(w http.ResponseWriter, r *http.Request) {
	t := r.URL.Query().Get("t")
	if t == "" || len(t) > 100 || r.Header.Get("Origin") == "" {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	history, _ := strconv.Atoi(r.URL.Query().Get("history"))
	history = min(max(history, 0), 5000)
	reqCols, _ := strconv.Atoi(r.URL.Query().Get("cols"))
	reqRows, _ := strconv.Atoi(r.URL.Query().Get("rows"))
	ws, err := websocket.Accept(w, r, nil) // nil options: the Origin must match the Host
	if err != nil {
		return
	}
	ws.SetReadLimit(1 << 20)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sendJSON := func(v any) error {
		b, _ := json.Marshal(v)
		wctx, c := context.WithTimeout(ctx, 10*time.Second)
		defer c()
		return ws.Write(wctx, websocket.MessageText, b)
	}

	f, ch, cols, rows, herr := h.Herdr.attach(t, history, reqCols, reqRows)
	if herr != nil {
		_ = sendJSON(map[string]any{"type": "error", "error": herr})
		ws.Close(websocket.StatusNormalClosure, "")
		return
	}
	defer f.c.Close()
	h.Herdr.AttachAdd(t, 1)
	defer h.Herdr.AttachAdd(t, -1)
	if sendJSON(map[string]any{"type": "attached", "terminal": t, "cols": cols, "rows": rows}) != nil {
		return
	}

	// held key, repeated here (see "hold" above)
	var holdMu sync.Mutex
	var holdKey string
	var holdSeen time.Time
	var holdN int
	go func() {
		tk := time.NewTicker(30 * time.Millisecond)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				holdMu.Lock()
				k := holdKey
				if k != "" && time.Since(holdSeen) > 3*time.Second {
					log.Printf("herdr: hold timed out on %s (no keepalive for 3 s, %d keys)", t, holdN)
					holdKey, k = "", ""
				}
				if k != "" {
					holdN++
				}
				holdMu.Unlock()
				if k != "" && f.send(ch, hcData, []byte(k)) != nil {
					cancel()
					return
				}
			}
		}
	}()

	// browser → herdr-core
	go func() {
		defer cancel()
		for {
			typ, b, err := ws.Read(ctx)
			if err != nil {
				_ = f.send(ch, hcClose, nil)
				return
			}
			if typ == websocket.MessageBinary {
				if f.send(ch, hcData, b) != nil {
					return
				}
				continue
			}
			var m struct {
				Type       string `json:"type"`
				Cols, Rows int
				Key        string
			}
			if json.Unmarshal(b, &m) == nil && m.Type == "hold" && len(m.Key) <= 16 {
				holdMu.Lock()
				if m.Key != "" && holdKey == "" { // first press: send at once
					log.Printf("herdr: hold %q on %s", m.Key, t)
					_ = f.send(ch, hcData, []byte(m.Key))
				} else if m.Key == "" && holdKey != "" {
					log.Printf("herdr: hold released on %s (after %d keys)", t, holdN)
				}
				if m.Key == "" || holdKey == "" {
					holdN = 0
				}
				holdKey, holdSeen = m.Key, time.Now()
				holdMu.Unlock()
				continue
			}
			if json.Unmarshal(b, &m) == nil && m.Type == "resize" && m.Cols > 0 && m.Rows > 0 && m.Cols < 1000 && m.Rows < 500 {
				if f.send(ch, hcResize, resizePayload(m.Cols, m.Rows)) != nil {
					return
				}
			}
		}
	}()
	go func() { <-ctx.Done(); f.c.Close() }()
	// keepalive: proxies (Cloudflare ~100s) and NATs drop idle WebSockets
	go func() {
		tk := time.NewTicker(25 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				pctx, c := context.WithTimeout(ctx, 15*time.Second)
				err := ws.Ping(pctx)
				c()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	// herdr-core → browser
	for {
		fch, kind, p, err := f.read()
		if err != nil {
			_ = sendJSON(map[string]any{"type": "closed", "reason": map[string]string{"reason": "connection lost"}})
			break
		}
		if fch != ch {
			continue
		}
		switch kind {
		case hcData:
			wctx, c := context.WithTimeout(ctx, 30*time.Second)
			err := ws.Write(wctx, websocket.MessageBinary, p)
			c()
			if err != nil {
				return
			}
			// credit back once the bytes are on their way to the browser
			cr := make([]byte, 4)
			binary.LittleEndian.PutUint32(cr, uint32(len(p)))
			if f.send(ch, hcCredit, cr) != nil {
				return
			}
		case hcResize:
			if len(p) == 4 {
				_ = sendJSON(map[string]any{"type": "size", "cols": binary.LittleEndian.Uint16(p[0:2]), "rows": binary.LittleEndian.Uint16(p[2:4])})
			}
		case hcClose:
			var reason any = map[string]string{}
			_ = json.Unmarshal(p, &reason)
			_ = sendJSON(map[string]any{"type": "closed", "reason": reason})
			ws.Close(websocket.StatusNormalClosure, "")
			return
		}
	}
	ws.Close(websocket.StatusNormalClosure, "")
}
