package network

import (
	"strings"
	"testing"
)

func TestSplitText(t *testing.T) {
	if p := SplitText("short", 4096); len(p) != 1 || p[0] != "short" {
		t.Fatalf("short: %q", p)
	}
	para := strings.Repeat("Слово слово слово. ", 100) // 1900 runes
	s := para + "\n\n" + para + "\n\n" + para
	parts := SplitText(s, 4096)
	if len(parts) != 2 {
		t.Fatalf("want 2 parts, got %d", len(parts))
	}
	for _, p := range parts {
		if TextLen(p) > 4096 {
			t.Fatalf("part too long: %d", TextLen(p))
		}
	}
	if parts[0] != strings.TrimSpace(para+"\n\n"+para) {
		t.Fatalf("not cut between paragraphs: …%q", parts[0][len(parts[0])-20:])
	}
	if strings.Join(strings.Fields(strings.Join(parts, " ")), " ") != strings.Join(strings.Fields(s), " ") {
		t.Fatal("text lost")
	}
	// no spaces at all: hard cut, emoji count as 2 UTF-16 units
	e := strings.Repeat("😀", 3000)
	for _, p := range SplitText(e, 4096) {
		if TextLen(p) > 4096 {
			t.Fatalf("emoji part too long: %d", TextLen(p))
		}
	}
	// a caption first
	if p := SplitTextFirst(s, 1024, 4096); TextLen(p[0]) > 1024 || len(p) != 3 {
		t.Fatalf("caption: %d parts, first %d", len(p), TextLen(p[0]))
	}
	// Register temporary drivers to test Parts() with and without splitting.
	regMu.Lock()
	drivers["test-split"] = Driver{ID: "test-split", Prefix: "ts", Limits: Limits{Text: 4096, Caption: 1024}, Splits: true}
	drivers["test-nosplit"] = Driver{ID: "test-nosplit", Prefix: "tn", Limits: Limits{Text: 65536, Caption: 1024}}
	regMu.Unlock()
	t.Cleanup(func() {
		regMu.Lock()
		delete(drivers, "test-split")
		delete(drivers, "test-nosplit")
		regMu.Unlock()
	})
	if n, l := Parts("test-split", s, false); n != 2 || l != 4096 {
		t.Fatalf("Parts: %d %d", n, l)
	}
	if n, _ := Parts("test-nosplit", s, false); n != 1 {
		t.Fatalf("nosplit Parts: %d", n)
	}
}
