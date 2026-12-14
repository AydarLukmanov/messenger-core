package network

// Message length limits of the networks and SplitText, which cuts a too-long text into messages
// that fit (at paragraph, then line, sentence, word boundaries) instead of failing the send.

import (
	"strings"
	"unicode/utf16"
)

// Limits: the longest text and media caption a network takes, in UTF-16 code units (how Telegram
// counts). 0 means no practical limit.
type Limits struct{ Text, Caption int }

// LimitsOf returns the limits of a network ("telegram", "whatsapp", …), as its plugin registered them.
func LimitsOf(network string) Limits {
	d, _ := DriverOf(network)
	return d.Limits
}

// Parts: how many messages text goes as on that network (with a file: the first part is its
// caption) and the limit that decides it. Only networks whose Send splits (Driver.Splits) send
// more than one; the others' limits are far above what Outgoing takes.
func Parts(network, text string, file bool) (parts, limit int) {
	d, _ := DriverOf(network)
	l := d.Limits
	limit = l.Text
	if file {
		limit = l.Caption
	}
	if !d.Splits {
		return 1, limit
	}
	return len(SplitTextFirst(text, limit, l.Text)), limit
}

// TextLen is the length of s as the limits count it (UTF-16 code units).
func TextLen(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

// SplitText cuts s into parts of at most max (TextLen) each, preferring to cut between paragraphs,
// then lines, sentences, words. max <= 0 or a short s gives s alone. Parts are trimmed of the blank
// space at the cut.
func SplitText(s string, max int) []string {
	return SplitTextFirst(s, max, max)
}

// SplitTextFirst is SplitText with a different limit for the first part (a media caption followed
// by plain messages).
func SplitTextFirst(s string, first, max int) []string {
	s = strings.TrimSpace(s)
	if max <= 0 || TextLen(s) <= first {
		return []string{s}
	}
	var parts []string
	limit := first
	for TextLen(s) > limit {
		cut := cutAt(s, limit)
		if p := strings.TrimSpace(s[:cut]); p != "" {
			parts = append(parts, p)
		}
		s = strings.TrimSpace(s[cut:])
		limit = max
	}
	if s != "" {
		parts = append(parts, s)
	}
	return parts
}

// cutAt: the byte index to cut s at so that s[:i] fits in limit, at the best boundary.
func cutAt(s string, limit int) int {
	end, n := 0, 0 // end: the byte index where the length reaches limit
	for i, r := range s {
		if n+utf16.RuneLen(r) > limit {
			break
		}
		n += utf16.RuneLen(r)
		end = i + len(string(r))
	}
	if end == 0 { // a single rune longer than limit (never with sane limits)
		_, w := firstRune(s)
		return w
	}
	head := s[:end]
	min := end / 3 // don't make tiny parts just to cut at a nicer place
	for _, sep := range []string{"\n\n", "\n", ". ", "! ", "? ", "; ", ", ", " "} {
		if i := strings.LastIndex(head, sep); i > 0 && i+len(sep) >= min {
			return i + len(sep)
		}
	}
	return end
}

func firstRune(s string) (rune, int) {
	for _, r := range s {
		return r, len(string(r))
	}
	return 0, 0
}
