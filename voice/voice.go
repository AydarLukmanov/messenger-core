// Virtual microphone streaming (local vmic and remote herdr-core over SSH) and voice HTTP routes.
package voice

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"messenger/agents"
	"messenger/store"
	"messenger/vmic"
)

// statusUpstream answers errors from upstream services. Not 502: Cloudflare (the
// public tunnel) replaces an origin's 502 with its own HTML error page, hiding the real message.
const statusUpstream = 424 // http.StatusFailedDependency

// Handler serves the /api/voice, /api/dictate, /api/dictations, and message transcript endpoints.
type Handler struct {
	Store       *store.Store
	Herdr       *agents.Herdr
	DataDir     string
	MediaPath   func(chatID, msgID string) string
	EnsureMedia func(ctx context.Context, chatID, msgID string) (store.Message, string, int, error)

	cfgOnce sync.Once
	cfg     *configStore
}

// RegisterRoutes mounts all voice, dictation, and transcription endpoints on mux.
func (h *Handler) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/voice", h.voice)
	mux.HandleFunc("GET /api/voice/config", h.getConfig)
	mux.HandleFunc("POST /api/voice/config", h.postConfig)
	mux.HandleFunc("POST /api/voice/config/test", h.testGeminiConfig)
	mux.HandleFunc("GET /api/dictate", h.dictate)
	mux.HandleFunc("POST /api/dictate/transcribe", h.dictateTranscribe)
	mux.HandleFunc("POST /api/voice/log", voiceLog)
	mux.HandleFunc("GET /api/chats/{id}/messages/{mid}/transcript", h.transcript)
	mux.HandleFunc("POST /api/chats/{id}/messages/{mid}/transcript", h.transcript)
	h.dictationRoutes(mux)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// One speaker at a time: a new voice connection takes over from the previous one.
var voiceMu sync.Mutex
var voiceCur context.CancelFunc

// voiceSink is where the audio goes: this computer's virtual mic (vmic) or a herdr-core machine's (over ssh).
type voiceSink interface {
	Write(p []byte)
	Close()
	// Drain blocks until the audio written so far has played (or max passes).
	Drain(max time.Duration)
}

// GET /api/voice?rate=48000[&machine=<herdr-core machine>] (WebSocket, same origin only): the browser's microphone as a virtual
// microphone on this computer (vmic/). Browser → server: binary = mono s16le PCM at rate.
// Server → browser: {"type":"ready",device,mic} once playing, or {"type":"error",error,hint}.
func (h *Handler) voice(w http.ResponseWriter, r *http.Request) {
	rate, _ := strconv.Atoi(r.URL.Query().Get("rate"))
	machine := r.URL.Query().Get("machine")
	log.Printf("voice: request rate=%d machine=%q from %s", rate, machine, r.Header.Get("User-Agent"))
	if r.Header.Get("Origin") == "" {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	ws, err := websocket.Accept(w, r, nil) // nil options: the Origin must match the Host
	if err != nil {
		return
	}
	ws.SetReadLimit(1 << 20)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sendJSON := func(v any) {
		b, _ := json.Marshal(v)
		wctx, c := context.WithTimeout(ctx, 5*time.Second)
		defer c()
		_ = ws.Write(wctx, websocket.MessageText, b)
	}

	voiceMu.Lock()
	if voiceCur != nil {
		voiceCur()
	}
	voiceCur = cancel
	var st voiceSink
	var device, mic string
	if machine == "" {
		var ls *localSink
		if ls, err = openLocalVoice(rate); err == nil {
			st, device, mic = ls, ls.s.Device, ls.s.Mic
		}
	} else {
		var rs *remoteSink
		if rs, err = h.openRemoteVoice(ctx, machine, rate); err == nil {
			st, device, mic = rs, machine+":vmic_sink", "VirtualMic-Mic on "+machine
		}
	}
	voiceMu.Unlock()
	if err != nil {
		m := map[string]string{"type": "error", "error": err.Error()}
		if errors.Is(err, vmic.ErrNoDevice) {
			m["hint"] = vmic.Hint()
		}
		sendJSON(m)
		ws.Close(websocket.StatusNormalClosure, "")
		return
	}
	defer st.Close()
	log.Printf("voice: streaming into %q", device)
	sendJSON(map[string]string{"type": "ready", "device": device, "mic": mic})

	go func() { // keepalive through proxies (Cloudflare drops idle WebSockets)
		tk := time.NewTicker(25 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				_ = ws.Ping(ctx)
			}
		}
	}()
	var got int
	var peak, loud int // loudest sample; samples above ~-30 dBFS (speech, not silence)
	start := time.Now()
	for {
		typ, b, err := ws.Read(ctx)
		if err != nil {
			break
		}
		if typ == websocket.MessageBinary {
			got += len(b)
			for i := 0; i+1 < len(b); i += 2 {
				v := int(int16(uint16(b[i]) | uint16(b[i+1])<<8))
				if v < 0 {
					v = -v
				}
				if v > peak {
					peak = v
				}
				if v > 1000 {
					loud++
				}
			}
			st.Write(b)
		} else if bytes.Contains(b, []byte(`"end"`)) {
			// the talk ended in the browser: tell it once the last words have played into the mic,
			// so it releases the talk key only then (else the program stops recording mid-word)
			go func() {
				t := time.Now()
				st.Drain(5 * time.Second)
				log.Printf("voice: drained in %d ms", time.Since(t).Milliseconds())
				sendJSON(map[string]string{"type": "drained"})
			}()
		}
	}
	ws.Close(websocket.StatusNormalClosure, "")
	stats := ""
	if ls, ok := st.(*localSink); ok {
		g, d := ls.s.Stats()
		stats = fmt.Sprintf(", %d gaps, %d ms dropped", g, d)
	}
	pct := 0
	if got > 0 {
		pct = loud * 100 / (got / 2)
	}
	log.Printf("voice: stopped (%d KB of audio received in %.1f s%s; peak %d%%, %d%% of samples loud)", got/1024, time.Since(start).Seconds(), stats, peak*100/32768, pct)
}

// remoteSink pipes the PCM over ssh into pacat on a Linux machine, into the "vmic_sink" null sink
// (set up once there: ~/.config/pipewire/pipewire-pulse.conf.d/vmic.conf, a "vmic_sink" null sink and a "vmic_mic" source).
type remoteSink struct {
	cmd *exec.Cmd
	ch  chan []byte
	cl  sync.Once
}

func (h *Handler) openRemoteVoice(ctx context.Context, machine string, rate int) (*remoteSink, error) {
	if rate < 8000 || rate > 192000 {
		return nil, fmt.Errorf("bad sample rate %d", rate)
	}
	resp := h.Herdr.Call("machine.list", nil)
	if resp.Error != nil {
		return nil, fmt.Errorf("herdr-core: %v", resp.Error)
	}
	var ml struct {
		Machines []struct{ Name, Target string }
	}
	_ = json.Unmarshal(resp.Result, &ml)
	target := ""
	for _, m := range ml.Machines {
		if m.Name == machine {
			target = m.Target
		}
	}
	if target == "" || strings.HasPrefix(target, "-") {
		return nil, fmt.Errorf("no herdr-core machine %q", machine)
	}
	target = strings.TrimPrefix(target, "ssh://")
	remote := fmt.Sprintf("XDG_RUNTIME_DIR=/run/user/$(id -u) exec pacat --device=vmic_sink --raw --format=s16le --rate=%d --channels=1 --latency-msec=60", rate)
	cmd := exec.CommandContext(ctx, "ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", target, remote)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("ssh %s: %w", target, err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select { // ssh + pacat failing fast (no route, no sink) shows up within this
	case err := <-done:
		return nil, fmt.Errorf("%s: %v %s", machine, err, strings.TrimSpace(stderr.String()))
	case <-time.After(1500 * time.Millisecond):
	}
	rs := &remoteSink{cmd: cmd, ch: make(chan []byte, 50)}
	go func() {
		defer in.Close()
		for p := range rs.ch {
			if _, err := in.Write(p); err != nil {
				log.Printf("voice: %s: %v %s", machine, err, strings.TrimSpace(stderr.String()))
				for range rs.ch { // drain until Close
				}
				return
			}
		}
	}()
	return rs, nil
}

func (r *remoteSink) Write(p []byte) {
	b := append([]byte(nil), p...)
	select {
	case r.ch <- b:
	default: // the link is behind: drop, so the voice stays live
	}
}

func (r *remoteSink) Drain(max time.Duration) {
	end := time.Now().Add(max)
	for len(r.ch) > 0 && time.Now().Before(end) {
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(250 * time.Millisecond) // ssh + pacat's own buffer (60 ms)
}

func (r *remoteSink) Close() {
	r.cl.Do(func() {
		close(r.ch)
		go func() { // let pacat play what it has, then end ssh
			time.Sleep(2 * time.Second)
			if r.cmd.Process != nil {
				_ = r.cmd.Process.Kill()
			}
		}()
	})
}

// POST /api/voice/log: one line from the browser's 🎤 code (debugging on phones), into the server log.
func voiceLog(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(io.LimitReader(r.Body, 2000))
	log.Printf("voice[browser]: %s", strings.ReplaceAll(string(b), "\n", " "))
	w.WriteHeader(http.StatusNoContent)
}

// The local virtual mic stays open between talks (opening/closing the audio device on every tap is
// what made coreaudiod hang); it closes after voiceIdle without talks, so an idle Mac isn't kept
// "playing audio". The default input is switched only during a talk (vmic.UseAsDefault).
const voiceIdle = 5 * time.Minute

var (
	vmicMu     sync.Mutex
	vmicCur    *vmic.Stream
	vmicActive int
	vmicTimer  *time.Timer
)

type localSink struct {
	s       *vmic.Stream
	release func()
	once    sync.Once
}

func (l *localSink) Write(p []byte) { l.s.Write(p) }
func (l *localSink) Drain(max time.Duration) {
	l.s.Flush()
	end := time.Now().Add(max)
	for !l.s.Drained() && time.Now().Before(end) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond) // the device's own buffer
}
func (l *localSink) Close() {
	l.once.Do(func() {
		l.release()
		vmicMu.Lock()
		vmicActive--
		armVmicIdle()
		vmicMu.Unlock()
	})
}

// armVmicIdle (vmicMu held): close the device after voiceIdle unless a talk starts.
func armVmicIdle() {
	if vmicActive > 0 || vmicCur == nil {
		return
	}
	if vmicTimer != nil {
		vmicTimer.Stop()
	}
	vmicTimer = time.AfterFunc(voiceIdle, func() {
		vmicMu.Lock()
		defer vmicMu.Unlock()
		if vmicActive == 0 && vmicCur != nil {
			vmicCur.Close()
			vmicCur = nil
			log.Printf("voice: virtual mic closed (idle)")
		}
	})
}

func openLocalVoice(rate int) (*localSink, error) {
	vmicMu.Lock()
	defer vmicMu.Unlock()
	if vmicTimer != nil {
		vmicTimer.Stop()
	}
	if vmicCur != nil && (vmicCur.Rate != rate || !vmicCur.Alive()) {
		if !vmicCur.Alive() {
			log.Printf("voice: virtual mic stopped playing (coreaudiod restarted?): reopening")
		}
		if vmicActive == 0 {
			vmicCur.Close()
		} // else a talk still writes to it; it's dropped and left to the GC
		vmicCur = nil
	}
	if vmicCur == nil {
		s, err := openVmic(rate)
		if err != nil {
			return nil, err
		}
		vmicCur = s
	}
	vmicCur.Reset()
	release, err := vmic.UseAsDefault(vmicCur.Mic)
	if err != nil {
		log.Printf("voice: %v", err)
		armVmicIdle()
		return nil, err
	}
	vmicActive++
	return &localSink{s: vmicCur, release: release}, nil
}

// openVmic is vmic.Open with a 20 s limit: macOS's coreaudiod is sometimes slow to start BlackHole
// (~11 s measured 2026-11-23, 0.2 s usually) or gets stuck and never returns. A stuck open is left behind, and the next calls fail at once.
var vmicOpening atomic.Bool

func openVmic(rate int) (*vmic.Stream, error) {
	if !vmicOpening.CompareAndSwap(false, true) {
		return nil, errors.New(vmicStuck)
	}
	type res struct {
		s   *vmic.Stream
		err error
	}
	ch := make(chan res, 1)
	go func() {
		s, err := vmic.Open(rate)
		vmicOpening.Store(false)
		ch <- res{s, err}
	}()
	select {
	case r := <-ch:
		return r.s, r.err
	case <-time.After(20 * time.Second):
		log.Printf("voice: opening the audio device hangs (coreaudiod stuck?)")
		go func() { // if it opens after all, keep it for the next talk
			r := <-ch
			if r.s == nil {
				return
			}
			vmicMu.Lock()
			defer vmicMu.Unlock()
			if vmicCur == nil {
				vmicCur = r.s
				log.Printf("voice: virtual mic opened late; kept for the next talk")
				armVmicIdle()
			} else {
				r.s.Close()
			}
		}()
		return nil, errors.New(vmicStuck)
	}
}

const vmicStuck = "the Mac's audio system is slow or stuck opening the virtual mic: try again in a few seconds; if it keeps failing, run sudo killall coreaudiod on the Mac"
