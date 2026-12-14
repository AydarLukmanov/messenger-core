// DeepSeek for dictation triage: chat completions on api.deepseek.com (DEEPSEEK_API_KEY in .env,
// model DEEPSEEK_MODEL, default deepseek-flash) with JSON output. Every call's tokens and its cost at the
// published prices (peak / off-peak) go to data/deepseek-usage.jsonl; GET /api/deepseek/usage sums them
// for the Subscriptions page (today, this month, last 30 days, a monthly estimate) with the account balance.
package projects

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const defaultDeepSeekModel = "deepseek-flash"

var deepSeekBase = "https://api.deepseek.com"

// deepSeekPrice: USD per 1M tokens at peak; off-peak is half (api-docs.deepseek.com/quick_start/pricing, 2026-11).
var deepSeekPrice = map[string]struct{ hit, miss, out float64 }{
	"deepseek-flash":    {0.006, 0.3, 1.2},
	"deepseek-v4-pro":   {0.044, 1.32, 3.96},
	"deepseek-v4-flash": {0.006, 0.3, 1.2},
}

// deepSeekPeak: 01:00–04:00 and 06:00–10:00 UTC, Monday–Friday (Chinese holidays are not known here).
func deepSeekPeak(t time.Time) bool {
	t = t.UTC()
	if wd := t.Weekday(); wd == time.Saturday || wd == time.Sunday {
		return false
	}
	h := t.Hour()
	return (h >= 1 && h < 4) || (h >= 6 && h < 10)
}

type deepSeekUse struct {
	At      time.Time `json:"at"`
	Model   string    `json:"model"`
	Purpose string    `json:"purpose"`
	Hit     int       `json:"cacheHit"`  // prompt tokens served from cache
	Miss    int       `json:"cacheMiss"` // prompt tokens not cached
	Out     int       `json:"out"`       // completion tokens (reasoning included)
	USD     float64   `json:"usd"`
}

func deepSeekCost(model string, at time.Time, hit, miss, out int) float64 {
	p, ok := deepSeekPrice[model]
	if !ok {
		p = deepSeekPrice[defaultDeepSeekModel]
	}
	usd := (float64(hit)*p.hit + float64(miss)*p.miss + float64(out)*p.out) / 1e6
	if !deepSeekPeak(at) {
		usd /= 2
	}
	return usd
}

var deepSeekLogMu sync.Mutex

func deepSeekLogPath(dataDir string) string { return filepath.Join(dataDir, "deepseek-usage.jsonl") }

func logDeepSeekUse(dataDir string, u deepSeekUse) {
	if dataDir == "" {
		return
	}
	b, _ := json.Marshal(u)
	deepSeekLogMu.Lock()
	defer deepSeekLogMu.Unlock()
	f, err := os.OpenFile(deepSeekLogPath(dataDir), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	f.Write(append(b, '\n'))
}

// deepSeekJSON asks DeepSeek for a JSON object (the schema goes into the system prompt) and logs the tokens.
func deepSeekJSON(ctx context.Context, dataDir, purpose, schema, prompt string) (json.RawMessage, error) {
	key := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY"))
	if key == "" {
		return nil, errors.New("deepseek: DEEPSEEK_API_KEY is not set in ~/.messenger/.env")
	}
	model := os.Getenv("DEEPSEEK_MODEL")
	if model == "" {
		model = defaultDeepSeekModel
	}
	body, _ := json.Marshal(map[string]any{
		"model": model,
		"messages": []map[string]string{
			{"role": "system", "content": "Answer with one JSON object only, matching this JSON schema:\n" + schema},
			{"role": "user", "content": prompt},
		},
		"response_format":  map[string]string{"type": "json_object"},
		"reasoning_effort": "low",
	})
	req, err := http.NewRequestWithContext(ctx, "POST", deepSeekBase+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, errors.New("deepseek: timed out")
		}
		return nil, fmt.Errorf("deepseek: %v", err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("deepseek: %s %s", res.Status, strings.TrimSpace(string(raw)))
	}
	var out struct {
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			Prompt int `json:"prompt_tokens"`
			Out    int `json:"completion_tokens"`
			Hit    int `json:"prompt_cache_hit_tokens"`
			Miss   int `json:"prompt_cache_miss_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("deepseek output: %v", err)
	}
	if out.Model == "" {
		out.Model = model
	}
	u := out.Usage
	if u.Hit+u.Miss == 0 {
		u.Miss = u.Prompt
	}
	now := time.Now()
	logDeepSeekUse(dataDir, deepSeekUse{At: now, Model: out.Model, Purpose: purpose, Hit: u.Hit, Miss: u.Miss, Out: u.Out,
		USD: deepSeekCost(out.Model, now, u.Hit, u.Miss, u.Out)})
	if len(out.Choices) == 0 || strings.TrimSpace(out.Choices[0].Message.Content) == "" {
		return nil, errors.New("deepseek: empty answer")
	}
	return json.RawMessage(out.Choices[0].Message.Content), nil
}

type deepSeekTotals struct {
	Calls  int     `json:"calls"`
	Input  int     `json:"input"`  // prompt tokens (cached + not)
	Cached int     `json:"cached"` // of which served from cache
	Output int     `json:"output"`
	USD    float64 `json:"usd"`
}

func (t *deepSeekTotals) add(u deepSeekUse) {
	t.Calls++
	t.Input += u.Hit + u.Miss
	t.Cached += u.Hit
	t.Output += u.Out
	t.USD += u.USD
}

type deepSeekReport struct {
	Configured bool           `json:"configured"`
	Model      string         `json:"model"`
	Today      deepSeekTotals `json:"today"`
	Month      deepSeekTotals `json:"month"`  // this calendar month
	Last30     deepSeekTotals `json:"last30"` // the last 30 days
	All        deepSeekTotals `json:"all"`
	Since      *time.Time     `json:"since,omitempty"` // first logged call
	MonthlyUSD float64        `json:"monthlyEstimate"` // last 30 days' pace (scaled when the log is younger)
	Balance    string         `json:"balance,omitempty"`
	Problem    string         `json:"problem,omitempty"`
}

func readDeepSeekUsage(dataDir string, now time.Time) deepSeekReport {
	r := deepSeekReport{Configured: strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")) != "", Model: os.Getenv("DEEPSEEK_MODEL")}
	if r.Model == "" {
		r.Model = defaultDeepSeekModel
	}
	deepSeekLogMu.Lock()
	f, err := os.Open(deepSeekLogPath(dataDir))
	if err == nil {
		day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
		month := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, now.Location())
		from30 := now.Add(-30 * 24 * time.Hour)
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			var u deepSeekUse
			if json.Unmarshal(sc.Bytes(), &u) != nil {
				continue
			}
			if r.Since == nil {
				at := u.At
				r.Since = &at
			}
			r.All.add(u)
			if !u.At.Before(day) {
				r.Today.add(u)
			}
			if !u.At.Before(month) {
				r.Month.add(u)
			}
			if u.At.After(from30) {
				r.Last30.add(u)
			}
		}
		f.Close()
	}
	deepSeekLogMu.Unlock()
	if r.Since != nil {
		days := now.Sub(*r.Since).Hours() / 24
		if days < 1 {
			days = 1
		}
		if days > 30 {
			days = 30
		}
		r.MonthlyUSD = r.Last30.USD / days * 30
	}
	return r
}

var deepSeekBalance struct {
	sync.Mutex
	at  time.Time
	val string
	err string
}

// fetchDeepSeekBalance: the account's remaining balance (cached for a minute), e.g. "¥139.89".
func fetchDeepSeekBalance(ctx context.Context) (string, string) {
	key := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY"))
	if key == "" {
		return "", ""
	}
	deepSeekBalance.Lock()
	defer deepSeekBalance.Unlock()
	if time.Since(deepSeekBalance.at) < time.Minute {
		return deepSeekBalance.val, deepSeekBalance.err
	}
	val, problem := "", ""
	req, _ := http.NewRequestWithContext(ctx, "GET", deepSeekBase+"/user/balance", nil)
	req.Header.Set("Authorization", "Bearer "+key)
	if res, err := http.DefaultClient.Do(req); err != nil {
		problem = "Could not check the balance."
	} else {
		var b struct {
			Infos []struct {
				Currency string `json:"currency"`
				Total    string `json:"total_balance"`
			} `json:"balance_infos"`
		}
		json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&b)
		res.Body.Close()
		var parts []string
		for _, i := range b.Infos {
			if i.Total == "" || strings.Trim(i.Total, "0.") == "" {
				continue
			}
			sym := map[string]string{"CNY": "¥", "USD": "$"}[i.Currency]
			if sym == "" {
				sym = i.Currency + " "
			}
			parts = append(parts, sym+i.Total)
		}
		if res.StatusCode != http.StatusOK {
			problem = "Could not check the balance (" + res.Status + ")."
		} else if len(parts) == 0 {
			val = "0"
		} else {
			val = strings.Join(parts, " + ")
		}
	}
	deepSeekBalance.at, deepSeekBalance.val, deepSeekBalance.err = time.Now(), val, problem
	return val, problem
}

// GetDeepSeekUsage handles GET /api/deepseek/usage: tokens and estimated cost of the DeepSeek calls made here.
func (h *Handler) GetDeepSeekUsage(w http.ResponseWriter, r *http.Request) {
	rep := readDeepSeekUsage(h.DataDir, time.Now())
	if rep.Configured {
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		rep.Balance, rep.Problem = fetchDeepSeekBalance(ctx)
	}
	writeJSON(w, rep)
}
