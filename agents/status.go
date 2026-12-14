package agents

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sync"
)

// The status line of an agent chat (Agents → Chat): model, effort, context used and the plan's
// rate limits, as fresh as the agent's own terminal shows them.
// Claude Code: ~/.claude/statusline.sh keeps the JSON Claude Code hands its status line, per session,
// in ~/.claude/statusline-cache/<session>.json (refreshed after every reply). Codex: the last
// turn_context and token_count lines of its session log (which carry its rate limits too).

type LimitWindow struct {
	Used     float64 `json:"used"`
	ResetsAt int64   `json:"resetsAt,omitempty"` // unix seconds
}

type AgentStatus struct {
	Model  string   `json:"model,omitempty"`
	Effort string   `json:"effort,omitempty"`
	Ctx    *float64 `json:"ctx,omitempty"` // percent of the context window used
	// the context in tokens: what the last request sent, and the window's size
	CtxTokens int64 `json:"ctxTokens,omitempty"`
	CtxWindow int64 `json:"ctxWindow,omitempty"`
	// tokens consumed by the session so far (every request summed): Total = input (new + cache write +
	// cache read) + output
	Used     *TokenUse    `json:"used,omitempty"`
	FiveHour *LimitWindow `json:"fiveHour,omitempty"`
	Weekly   *LimitWindow `json:"weekly,omitempty"`
	Cost     *float64     `json:"cost,omitempty"`    // USD estimate of the session (Claude Code)
	Updated  int64        `json:"updated,omitempty"` // unix seconds the figures were written
}

type TokenUse struct {
	Input      int64 `json:"input"`      // new (uncached) input
	CacheWrite int64 `json:"cacheWrite"` // input written to the cache
	CacheRead  int64 `json:"cacheRead"`  // input read from the cache
	Output     int64 `json:"output"`
	Total      int64 `json:"total"`
}

// AgentStatusOf reads the current status line metadata (model, effort, context usage, rate limits) for a session.
func AgentStatusOf(agent, session, transcript string) *AgentStatus {
	switch agent {
	case "claude-code":
		st := claudeStatus(session)
		if u := claudeUsage(transcript); u != nil && u.Total > 0 {
			if st == nil {
				st = &AgentStatus{}
			}
			st.Used = u
		}
		return st
	case "codex":
		return codexStatus(transcript)
	}
	return nil
}

func claudeStatus(session string) *AgentStatus {
	if !sessionIDRe.MatchString(session) {
		return nil
	}
	home, _ := os.UserHomeDir()
	path := filepath.Join(home, ".claude", "statusline-cache", session+".json")
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var in struct {
		Model struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
		} `json:"model"`
		Effort struct {
			Level string `json:"level"`
		} `json:"effort"`
		ContextWindow struct {
			UsedPercentage *float64 `json:"used_percentage"`
			Size           int64    `json:"context_window_size"`
			Current        *struct {
				Input      int64 `json:"input_tokens"`
				CacheWrite int64 `json:"cache_creation_input_tokens"`
				CacheRead  int64 `json:"cache_read_input_tokens"`
			} `json:"current_usage"`
		} `json:"context_window"`
		RateLimits struct {
			FiveHour *struct {
				UsedPercentage float64 `json:"used_percentage"`
				ResetsAt       int64   `json:"resets_at"`
			} `json:"five_hour"`
			SevenDay *struct {
				UsedPercentage float64 `json:"used_percentage"`
				ResetsAt       int64   `json:"resets_at"`
			} `json:"seven_day"`
		} `json:"rate_limits"`
		Cost struct {
			TotalCostUSD *float64 `json:"total_cost_usd"`
		} `json:"cost"`
	}
	if json.Unmarshal(data, &in) != nil {
		return nil
	}
	st := &AgentStatus{Model: in.Model.DisplayName, Effort: in.Effort.Level, Ctx: in.ContextWindow.UsedPercentage, Cost: in.Cost.TotalCostUSD, CtxWindow: in.ContextWindow.Size}
	if c := in.ContextWindow.Current; c != nil {
		st.CtxTokens = c.Input + c.CacheWrite + c.CacheRead
	}
	// Show context against the auto-compact window (e.g. 300k) when it is smaller than the model's window.
	if w := claudeAutoCompactWindow(in.Model.ID); w > 0 && (st.CtxWindow == 0 || w < st.CtxWindow) {
		st.CtxWindow = w
		if in.ContextWindow.Current != nil {
			p := float64(st.CtxTokens) * 100 / float64(w)
			st.Ctx = &p
		}
	}
	if w := in.RateLimits.FiveHour; w != nil {
		st.FiveHour = &LimitWindow{w.UsedPercentage, w.ResetsAt}
	}
	if w := in.RateLimits.SevenDay; w != nil {
		st.Weekly = &LimitWindow{w.UsedPercentage, w.ResetsAt}
	}
	if fi, err := os.Stat(path); err == nil {
		st.Updated = fi.ModTime().Unix()
	}
	return st
}

// codexStatus: the last turn_context (model, effort) and token_count (context, rate limits) in the
// last 512 KB of a Codex session log.
func codexStatus(path string) *AgentStatus {
	if path == "" {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil
	}
	const tail = 512 << 10
	start := max(fi.Size()-tail, 0)
	buf := make([]byte, fi.Size()-start)
	if _, err := f.ReadAt(buf, start); err != nil && err != io.EOF {
		return nil
	}
	st := &AgentStatus{Updated: fi.ModTime().Unix()}
	var haveCtx, haveTokens bool
	lines := bytes.Split(buf, []byte{'\n'})
	for i := len(lines) - 1; i >= 0 && !(haveCtx && haveTokens); i-- {
		l := lines[i]
		switch {
		case !haveCtx && bytes.Contains(l, []byte(`"type":"turn_context"`)):
			var e struct {
				Payload struct {
					Model  string `json:"model"`
					Effort string `json:"effort"`
				} `json:"payload"`
			}
			if json.Unmarshal(l, &e) == nil {
				st.Model, st.Effort, haveCtx = e.Payload.Model, e.Payload.Effort, true
			}
		case !haveTokens && bytes.Contains(l, []byte(`"token_count"`)):
			var e struct {
				Payload struct {
					Info *struct {
						Window int64 `json:"model_context_window"`
						Last   struct {
							Input int64 `json:"input_tokens"`
							Total int64 `json:"total_tokens"`
						} `json:"last_token_usage"`
						Sum struct {
							Input  int64 `json:"input_tokens"`
							Cached int64 `json:"cached_input_tokens"`
							Write  int64 `json:"cache_write_input_tokens"`
							Output int64 `json:"output_tokens"`
							Total  int64 `json:"total_tokens"`
						} `json:"total_token_usage"`
					} `json:"info"`
					RateLimits *struct {
						Primary, Secondary *struct {
							UsedPercent float64 `json:"used_percent"`
							Minutes     int     `json:"window_minutes"`
							ResetsAt    int64   `json:"resets_at"`
						}
					} `json:"rate_limits"`
				} `json:"payload"`
			}
			if json.Unmarshal(l, &e) != nil {
				continue
			}
			haveTokens = true
			if in := e.Payload.Info; in != nil && in.Window > 0 {
				p := float64(in.Last.Total) * 100 / float64(in.Window)
				st.Ctx = &p
				st.CtxTokens, st.CtxWindow = in.Last.Total, in.Window
			}
			if in := e.Payload.Info; in != nil && in.Sum.Total > 0 {
				s := in.Sum // Codex counts cached input inside input_tokens
				st.Used = &TokenUse{Input: max(s.Input-s.Cached-s.Write, 0), CacheWrite: s.Write, CacheRead: s.Cached, Output: s.Output, Total: s.Total}
			}
			if rl := e.Payload.RateLimits; rl != nil {
				for _, w := range []*struct {
					UsedPercent float64 `json:"used_percent"`
					Minutes     int     `json:"window_minutes"`
					ResetsAt    int64   `json:"resets_at"`
				}{rl.Primary, rl.Secondary} {
					if w == nil {
						continue
					}
					lw := &LimitWindow{w.UsedPercent, w.ResetsAt}
					if w.Minutes <= 300 {
						st.FiveHour = lw
					} else {
						st.Weekly = lw
					}
				}
			}
		}
	}
	if !haveCtx && !haveTokens {
		return nil
	}
	return st
}

// claudeUsage sums the usage of every request in a Claude Code session log. Logs only grow, so the
// sums are kept per file and only the new part is read on the next call. A reply is written as
// several lines that repeat its usage; each message id counts once.
type usageScan struct {
	off  int64
	u    TokenUse
	seen map[string]bool
}

var (
	usageMu    sync.Mutex
	usageScans = map[string]*usageScan{}
)

func claudeUsage(path string) *TokenUse {
	if path == "" {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil
	}
	usageMu.Lock()
	defer usageMu.Unlock()
	sc := usageScans[path]
	if sc == nil || fi.Size() < sc.off {
		sc = &usageScan{seen: map[string]bool{}}
		usageScans[path] = sc
	}
	if fi.Size() > sc.off {
		if _, err := f.Seek(sc.off, io.SeekStart); err != nil {
			return nil
		}
		r := bufio.NewReaderSize(f, 1<<20)
		needle := []byte(`"usage"`)
		for {
			line, err := r.ReadBytes('\n')
			if err != nil {
				break // a partly written last line is read again next time
			}
			sc.off += int64(len(line))
			if !bytes.Contains(line, needle) || !bytes.Contains(line, []byte(`"type":"assistant"`)) {
				continue
			}
			var e struct {
				Message struct {
					ID    string `json:"id"`
					Usage *struct {
						Input      int64 `json:"input_tokens"`
						CacheWrite int64 `json:"cache_creation_input_tokens"`
						CacheRead  int64 `json:"cache_read_input_tokens"`
						Output     int64 `json:"output_tokens"`
					} `json:"usage"`
				} `json:"message"`
			}
			if json.Unmarshal(line, &e) != nil || e.Message.Usage == nil {
				continue
			}
			if id := e.Message.ID; id != "" {
				if sc.seen[id] {
					continue
				}
				sc.seen[id] = true
			}
			u := e.Message.Usage
			sc.u.Input += u.Input
			sc.u.CacheWrite += u.CacheWrite
			sc.u.CacheRead += u.CacheRead
			sc.u.Output += u.Output
		}
	}
	u := sc.u
	u.Total = u.Input + u.CacheWrite + u.CacheRead + u.Output
	return &u
}

// claudeAutoCompactWindow: autoCompactWindow from ~/.claude/settings.json (a per-model value under
// modelSettings wins), or 0. Only plain numbers count; Claude Code compacts there, so that's the usable window.
func claudeAutoCompactWindow(modelID string) int64 {
	home, err := os.UserHomeDir()
	if err != nil {
		return 0
	}
	data, err := os.ReadFile(filepath.Join(home, ".claude", "settings.json"))
	if err != nil {
		return 0
	}
	var s struct {
		AutoCompactWindow any `json:"autoCompactWindow"`
		ModelSettings     map[string]struct {
			AutoCompactWindow any `json:"autoCompactWindow"`
		} `json:"modelSettings"`
	}
	if json.Unmarshal(data, &s) != nil {
		return 0
	}
	num := func(v any) int64 {
		if f, ok := v.(float64); ok && f >= 100000 {
			return int64(f)
		}
		return 0
	}
	if m, ok := s.ModelSettings[modelID]; ok {
		if w := num(m.AutoCompactWindow); w > 0 {
			return w
		}
	}
	return num(s.AutoCompactWindow)
}
