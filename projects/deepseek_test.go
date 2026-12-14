package projects

import (
	"math"
	"testing"
	"time"
)

func TestDeepSeekCostAndUsage(t *testing.T) {
	peak := time.Date(2026, 11, 30, 7, 0, 0, 0, time.UTC) // Monday 07:00 UTC
	off := time.Date(2026, 11, 29, 7, 0, 0, 0, time.UTC)  // Sunday
	if c := deepSeekCost("deepseek-flash", peak, 1e6, 1e6, 1e6); math.Abs(c-1.506) > 1e-9 {
		t.Fatalf("peak cost %v", c)
	}
	if c := deepSeekCost("deepseek-flash", off, 0, 1e6, 0); math.Abs(c-0.15) > 1e-9 {
		t.Fatalf("off-peak cost %v", c)
	}
	dir := t.TempDir()
	logDeepSeekUse(dir, deepSeekUse{At: off, Model: "deepseek-flash", Miss: 1000, Out: 100, USD: 0.01})
	logDeepSeekUse(dir, deepSeekUse{At: peak, Model: "deepseek-flash", Hit: 500, Miss: 500, Out: 50, USD: 0.02})
	r := readDeepSeekUsage(dir, peak.Add(time.Hour))
	if r.All.Calls != 2 || r.All.Input != 2000 || r.All.Cached != 500 || r.All.Output != 150 || r.Today.Calls != 1 {
		t.Fatalf("totals %+v today %+v", r.All, r.Today)
	}
	if math.Abs(r.MonthlyUSD-0.03/(25.0/24)*30) > 1e-9 { // 25 h of log, scaled to 30 days
		t.Fatalf("monthly %v", r.MonthlyUSD)
	}
}
