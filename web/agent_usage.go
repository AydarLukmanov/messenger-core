// Usage view: the Claude / Codex / Antigravity plan limits (5 h, weekly) read with the optional codexbar CLI
// (CodexBar app; $CODEXBAR overrides its path), cached. Without it the view says how to get it.
package web

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

type quotaWindow struct {
	Used     *float64 `json:"usedPercent"`
	ResetsAt string   `json:"resetsAt,omitempty"`
	Minutes  int      `json:"windowMinutes,omitempty"`
}
type quotaRow struct {
	Title  string      `json:"title"`
	Window quotaWindow `json:"window"`
}
type quotaReport struct {
	Rows    []quotaRow `json:"rows"`
	Updated string     `json:"updatedAt,omitempty"`
	Problem string     `json:"problem,omitempty"`
}
type quotaCache struct {
	sync.Mutex
	checked time.Time
	report  quotaReport
}

var quotas = map[string]*quotaCache{"codex": {}, "claude": {}, "antigravity": {}}

func readQuota(provider string) quotaReport {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cli := codexbarPath()
	if cli == "" {
		return quotaReport{Problem: "Plan limits need the codexbar CLI (CodexBar app); set CODEXBAR in .env if it isn't on PATH."}
	}
	args := []string{"usage", "--provider", provider, "--json", "--no-credits"}
	if provider == "claude" {
		args = append(args, "--source", "cli")
	}
	data, err := exec.CommandContext(ctx, cli, args...).Output()
	var reports []struct {
		Provider string
		Usage    struct {
			Primary, Secondary, Tertiary quotaWindow
			UpdatedAt                    string
			ExtraRateWindows             []quotaRow
		}
	}
	unavailable := quotaReport{Problem: "Could not read limits. Check this provider in CodexBar on the Mac."}
	if err != nil || json.Unmarshal(data, &reports) != nil {
		return unavailable
	}
	for _, report := range reports {
		if report.Provider != provider {
			continue
		}
		u := report.Usage
		result := quotaReport{Updated: u.UpdatedAt}
		add := func(title string, w quotaWindow) {
			if w.Used != nil {
				result.Rows = append(result.Rows, quotaRow{title, w})
			}
		}
		if provider != "antigravity" || len(u.ExtraRateWindows) == 0 {
			add("Session", u.Primary)
			add("Weekly", u.Secondary)
			add("Additional limit", u.Tertiary)
		}
		for _, row := range u.ExtraRateWindows {
			add(row.Title, row.Window)
		}
		if len(result.Rows) > 0 {
			return result
		}
	}
	return unavailable
}

func agentUsage(w http.ResponseWriter, r *http.Request) {
	provider := r.PathValue("provider")
	cache := quotas[provider]
	if cache == nil {
		http.NotFound(w, r)
		return
	}
	cache.Lock()
	if time.Since(cache.checked) >= time.Minute {
		fresh := readQuota(provider)
		if fresh.Problem != "" && len(cache.report.Rows) > 0 {
			cache.report.Problem = fresh.Problem
		} else {
			cache.report = fresh
		}
		cache.checked = time.Now()
	}
	report := cache.report
	cache.Unlock()
	writeJSON(w, report)
}

// codexbarPath finds the codexbar CLI: $CODEXBAR, PATH, then Homebrew's prefix; "" = not installed.
func codexbarPath() string {
	if p := strings.TrimSpace(os.Getenv("CODEXBAR")); p != "" {
		return p
	}
	if p, err := exec.LookPath("codexbar"); err == nil {
		return p
	}
	if _, err := os.Stat("/opt/homebrew/bin/codexbar"); err == nil {
		return "/opt/homebrew/bin/codexbar"
	}
	return ""
}
