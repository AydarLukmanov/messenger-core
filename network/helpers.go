package network

import (
	"context"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"messenger/store"
)

// Shared formatting, file, voice, and contact-matching helpers used across network clients.

// FetchURL downloads a public CDN picture URL (WhatsApp/Zalo avatars) into w.
// Wired at startup to the SSRF-checked HTTP client in main.
var FetchURL func(ctx context.Context, u string, w io.Writer) error

// LocationText formats a location message as recognized by Media.tsx.
func LocationText(lat, long float64, place string) string {
	s := fmt.Sprintf("📍 Location %.5f, %.5f", lat, long)
	if place = strings.TrimSpace(place); place != "" {
		s += "\n" + place
	}
	return s
}

// ContactText is "👤 name · phone" (either may be missing).
func ContactText(name, phone string) string {
	name, phone = strings.TrimSpace(name), strings.TrimSpace(phone)
	if name == "" {
		name = "Contact"
	}
	if phone != "" {
		if phone[0] != '+' && len(phone) > 8 && !strings.ContainsAny(phone, " ()-") {
			phone = "+" + phone // Telegram gives international numbers without +
		}
		return "👤 " + name + " · " + phone
	}
	return "👤 " + name
}

// VCardPhone returns the first phone number of a vCard (TEL;...:+1 234 or TEL;waid=…:+…).
func VCardPhone(vcard string) string {
	for _, line := range strings.Split(strings.ReplaceAll(vcard, "\r\n", "\n"), "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		k = strings.ToUpper(k)
		if i := strings.LastIndexByte(k, '.'); i >= 0 && !strings.Contains(k[:i], ";") {
			k = k[i+1:] // grouped property: item1.TEL
		}
		if k == "TEL" || strings.HasPrefix(k, "TEL;") {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// CleanFileName sanitizes an uploaded filename to a safe basename.
func CleanFileName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return "file"
	}
	name = filepath.Base(name)
	if name == "" || name == "." || name == ".." || name == "/" || name == string(filepath.Separator) {
		return "file"
	}
	return name
}

// DetectFileMIME guesses a MIME type from the filename extension, HTTP header, or content bytes.
func DetectFileMIME(name, headerType string, data []byte) string {
	if ext := filepath.Ext(name); ext != "" {
		if t := mime.TypeByExtension(ext); t != "" {
			if mt, _, err := mime.ParseMediaType(t); err == nil && mt != "" {
				return mt
			}
			return t
		}
	}
	if headerType != "" {
		if mt, _, err := mime.ParseMediaType(headerType); err == nil && mt != "" && mt != "application/octet-stream" {
			return mt
		}
	}
	return http.DetectContentType(data)
}

// VoiceMessage constructs a stored voice note message.
func VoiceMessage(chatID, id string, replyTo string, topic int) store.Message {
	return store.Message{
		ChatID:    chatID,
		ID:        id,
		Text:      "🎤 Voice message",
		TS:        time.Now().Unix(),
		ReplyToID: replyTo,
		Topic:     topic,
		Media:     "voice",
		Mime:      "audio/ogg",
	}
}

// Resample stretches or squeezes waveform levels to n values (max of each bucket).
func Resample(levels []int, n int) []int {
	out := make([]int, n)
	if len(levels) == 0 {
		return out
	}
	for i := range out {
		a, b := i*len(levels)/n, (i+1)*len(levels)/n
		if b <= a {
			b = a + 1
		}
		for _, v := range levels[a:min(b, len(levels))] {
			out[i] = max(out[i], v)
		}
	}
	return out
}

// MatchContact reports whether q matches a contact's name or details (case-insensitive, or by phone digits).
func MatchContact(q, name string, details ...string) bool {
	if q == "" {
		return true
	}
	lq := strings.ToLower(strings.TrimPrefix(q, "@"))
	if strings.Contains(strings.ToLower(name), lq) {
		return true
	}
	dq := Digits(q)
	for _, d := range details {
		if d == "" {
			continue
		}
		if strings.Contains(strings.ToLower(d), lq) || (len(dq) >= 3 && strings.Contains(Digits(d), dq)) {
			return true
		}
	}
	return false
}

// Digits keeps only the ASCII digits of s.
func Digits(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, s)
}

// PhoneQuery returns the digits of q when q looks like a phone number (+, digits, spaces, dashes).
func PhoneQuery(q string) string {
	if q == "" {
		return ""
	}
	for _, r := range q {
		if !(unicode.IsDigit(r) || strings.ContainsRune("+ -().", r)) {
			return ""
		}
	}
	if d := Digits(q); len(d) >= 7 && len(d) <= 15 {
		return d
	}
	return ""
}
