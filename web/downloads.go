// downloads.go: GET /api/downloads/{name} hands out files the user (or an agent) put in data/downloads, e.g. app builds, behind the app login.
package web

import (
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func (s *Server) downloadsDir() string { return filepath.Join(s.DataDir, "downloads") }

// serveDownload serves one regular file from data/downloads as an attachment (Range supported for big files).
// Only a plain file name is accepted and symlinks are refused, so nothing outside that folder is reachable.
func (s *Server) serveDownload(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if name == "" || strings.HasPrefix(name, ".") || strings.ContainsAny(name, `/\`+"\x00") || filepath.Base(name) != name {
		http.Error(w, "invalid file name", http.StatusBadRequest)
		return
	}
	path := filepath.Join(s.downloadsDir(), name)
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() {
		http.Error(w, "file not found", http.StatusNotFound)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		http.Error(w, "file not found", http.StatusNotFound)
		return
	}
	defer f.Close()
	hdr := w.Header()
	ctype := "application/octet-stream"
	if strings.EqualFold(filepath.Ext(name), ".apk") {
		ctype = "application/vnd.android.package-archive" // lets Android hand it to the package installer
	}
	hdr.Set("Content-Type", ctype)
	hdr.Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(name, `"`, "")+`"`)
	hdr.Set("Content-Security-Policy", "sandbox")
	hdr.Set("X-Content-Type-Options", "nosniff")
	hdr.Set("Cache-Control", "private, no-store")
	cw := &countingWriter{ResponseWriter: w}
	http.ServeContent(cw, r, name, st.ModTime(), f)
	log.Printf("download %s: sent %d of %d bytes (range %q, %s)", name, cw.n, st.Size(), r.Header.Get("Range"), deviceOf(r))
}

// countingWriter counts body bytes so the log shows whether a download finished.
type countingWriter struct {
	http.ResponseWriter
	n int64
}

func (c *countingWriter) Write(b []byte) (int, error) {
	n, err := c.ResponseWriter.Write(b)
	c.n += int64(n)
	return n, err
}
