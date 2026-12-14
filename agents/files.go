package agents

// Agents → Chat view: files the agent made (an HTML report, an SVG chart, a screenshot) shown inline.
// GET /api/herdr/file?t=<terminal>&path=<absolute path> returns the file, but only
//   - for local terminals (the file must be on this Mac),
//   - for viewable types (vizTypes) up to agentFileMax bytes, after resolving symlinks,
//   - and only if that path string appears in the terminal's own session log, so the endpoint cannot be
//     used to read arbitrary files: the agent must have written, edited, read or named it.
// The bytes are untrusted (agent-made HTML runs scripts): the response carries a CSP sandbox without
// allow-same-origin, and the UI shows it in an iframe sandbox="allow-scripts" (web/src/AgentViz.tsx).

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"unicode/utf16"
)

const agentFileMax = 8 << 20

var vizTypes = map[string]string{
	".html": "text/html; charset=utf-8",
	".htm":  "text/html; charset=utf-8",
	".svg":  "image/svg+xml",
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
}

// HerdrFile handles GET /api/herdr/file?t=<terminal address>&path=<absolute path>.
func (h *Handler) HerdrFile(w http.ResponseWriter, r *http.Request) {
	if !HerdrCSRF(w, r) {
		return
	}
	q := r.URL.Query()
	sess, ok := ResolveChatTarget(h.Herdr, q.Get("t"))
	if !ok {
		http.Error(w, "terminal not found", http.StatusNotFound)
		return
	}
	logPath := ""
	if sess.Machine == "" {
		logPath = TranscriptFile(sess.Agent, sess.SessionID)
	}
	if logPath == "" {
		http.Error(w, "no local session log for this terminal", http.StatusNotFound)
		return
	}
	f, st, ctype, code, err := OpenAgentFile(logPath, sess.Cwd, q.Get("path"))
	if err != nil {
		http.Error(w, err.Error(), code)
		return
	}
	defer f.Close()
	hdr := w.Header()
	hdr.Set("Content-Type", ctype)
	hdr.Set("Content-Length", strconv.FormatInt(st.Size(), 10))
	hdr.Set("Content-Security-Policy", "sandbox allow-scripts; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'")
	hdr.Set("X-Content-Type-Options", "nosniff")
	hdr.Set("Cache-Control", "no-store")
	hdr.Set("Cross-Origin-Resource-Policy", "same-origin")
	io.Copy(w, io.LimitReader(f, st.Size()))
}

// OpenAgentFile applies the guard: target must be an absolute path of a viewable type, mentioned in the
// session log at logPath (as is, JSON-escaped, or relative to cwd), and resolve (after symlinks) to a
// regular file of a viewable type no bigger than agentFileMax. On failure it returns the HTTP status.
func OpenAgentFile(logPath, cwd, target string) (*os.File, os.FileInfo, string, int, error) {
	if target == "" || !filepath.IsAbs(target) || strings.ContainsRune(target, 0) {
		return nil, nil, "", http.StatusBadRequest, errors.New("path must be absolute")
	}
	if vizTypes[strings.ToLower(filepath.Ext(target))] == "" {
		return nil, nil, "", http.StatusForbidden, errors.New("not a viewable file type")
	}
	if !logMentions(logPath, mentionNeedles(cwd, target)) {
		return nil, nil, "", http.StatusForbidden, errors.New("this file is not in the agent's conversation")
	}
	real, err := filepath.EvalSymlinks(target)
	if err != nil {
		return nil, nil, "", http.StatusNotFound, errors.New("file not found")
	}
	ctype := vizTypes[strings.ToLower(filepath.Ext(real))]
	if ctype == "" {
		return nil, nil, "", http.StatusForbidden, errors.New("not a viewable file type")
	}
	f, err := os.Open(real)
	if err != nil {
		return nil, nil, "", http.StatusNotFound, errors.New("file not found")
	}
	st, err := f.Stat() // of the opened file, so it cannot be swapped after the checks
	switch {
	case err != nil || !st.Mode().IsRegular():
		f.Close()
		return nil, nil, "", http.StatusForbidden, errors.New("not a regular file")
	case st.Size() > agentFileMax:
		f.Close()
		return nil, nil, "", http.StatusRequestEntityTooLarge, errors.New("file too big to preview (max 8 MB)")
	}
	return f, st, ctype, 0, nil
}

// mentionNeedles: the strings whose presence in the log counts as a mention of target.
func mentionNeedles(cwd, target string) [][]byte {
	var out [][]byte
	add := func(s string) {
		if s == "" {
			return
		}
		for _, n := range out {
			if string(n) == s {
				return
			}
		}
		out = append(out, []byte(s))
	}
	jsonEsc := func(s string) string {
		b, _ := json.Marshal(s)
		return string(b[1 : len(b)-1])
	}
	add(target)
	add(jsonEsc(target))
	add(asciiEsc(jsonEsc(target)))
	add(strings.ReplaceAll(jsonEsc(target), "/", "\\/"))
	// a relative path the agent used inside its working directory (Codex apply_patch, agy)
	if cwd != "" && filepath.IsAbs(cwd) {
		if rel, err := filepath.Rel(filepath.Clean(cwd), filepath.Clean(target)); err == nil && rel != "." && !strings.HasPrefix(rel, "..") {
			add(rel)
			add(jsonEsc(rel))
		}
	}
	return out
}

// asciiEsc: non-ASCII characters as \uXXXX, as JSON writers with ensure_ascii (Python) store them.
func asciiEsc(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r < 0x80 {
			b.WriteRune(r)
			continue
		}
		for _, u := range utf16.Encode([]rune{r}) {
			fmt.Fprintf(&b, "\\u%04x", u)
		}
	}
	return b.String()
}

// isPathByte: bytes that can continue a path, so a match next to one is part of a longer path.
func isPathByte(c byte) bool {
	return c >= 0x80 || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
		strings.IndexByte("._-/~+@%", c) >= 0
}

// boundaryOK: the match at buf[i:j] is a whole path, not part of a longer one ("/x/a.html" does not
// mention "/a.html", nor does "/a.html.bak"). A JSON escape just before it (\n/path) is a boundary.
func boundaryOK(buf []byte, i, j int) bool {
	if i > 0 && isPathByte(buf[i-1]) {
		if !(i > 1 && buf[i-2] == '\\' && strings.IndexByte("nrtbf/", buf[i-1]) >= 0) {
			return false
		}
	}
	if j < len(buf) && isPathByte(buf[j]) {
		// "a.html." at the end of a sentence still names a.html
		if !(buf[j] == '.' && (j+1 == len(buf) || !isPathByte(buf[j+1]))) {
			return false
		}
	}
	return true
}

type mentionScan struct {
	size  int64 // log size when scanned
	found bool
}

var (
	mentionMu    sync.Mutex
	mentionCache = map[string]mentionScan{} // log path + NUL + needles -> scan result
)

// logMentions reports whether any needle appears (as a whole path) in the file at logPath. The file is
// streamed in chunks; results are cached per (log, needles) and a grown log is scanned only from where
// the last scan ended (logs are append-only).
func logMentions(logPath string, needles [][]byte) bool {
	f, err := os.Open(logPath)
	if err != nil {
		return false
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	size := st.Size()
	maxLen := 0
	for _, n := range needles {
		maxLen = max(maxLen, len(n))
	}
	if maxLen == 0 {
		return false
	}
	key := logPath + "\x00" + string(bytes.Join(needles, []byte{0}))
	mentionMu.Lock()
	c, ok := mentionCache[key]
	mentionMu.Unlock()
	var start int64
	if ok && size >= c.size {
		if c.found {
			return true
		}
		if size == c.size {
			return false
		}
		start = max(0, c.size-int64(maxLen)-2)
	}
	found := scanFor(f, start, maxLen, needles)
	mentionMu.Lock()
	if len(mentionCache) > 1000 {
		clear(mentionCache)
	}
	mentionCache[key] = mentionScan{size: size, found: found}
	mentionMu.Unlock()
	return found
}

func scanFor(f *os.File, start int64, maxLen int, needles [][]byte) bool {
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return false
	}
	keep := maxLen + 2 // carried over between chunks: a match across the seam, and two bytes before it
	buf := make([]byte, 0, keep+1<<20)
	chunk := make([]byte, 1<<20)
	fromStart := start == 0 // buf begins at the start of the file
	for {
		n, err := io.ReadFull(f, chunk)
		buf = append(buf, chunk[:n]...)
		eof := err != nil
		if bufMentions(buf, needles, fromStart, eof) {
			return true
		}
		if eof {
			return false
		}
		if len(buf) > keep {
			buf = append(buf[:0], buf[len(buf)-keep:]...)
			fromStart = false
		}
	}
}

// bufMentions: a whole-path match in buf. Matches without two bytes of left context are skipped unless
// buf starts the file (they were seen in the previous chunk); matches touching the end of buf are
// skipped unless it is the end of the file (they are seen again in the next chunk).
func bufMentions(buf []byte, needles [][]byte, fromStart, eof bool) bool {
	for _, nd := range needles {
		for off := 0; ; {
			i := bytes.Index(buf[off:], nd)
			if i < 0 {
				break
			}
			i += off
			j := i + len(nd)
			if (fromStart || i >= 2) && (eof || j < len(buf)) && boundaryOK(buf, i, j) {
				return true
			}
			off = i + 1
		}
	}
	return false
}
