// Static asset caching middleware: long-lived immutable cache and gzip compression for hashed bundles.
package web

import (
	"bytes"
	"compress/gzip"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"
)

// cacheAssets serves the built JS/CSS bundles (web/dist/assets/, file names carry a content hash) with a
// long cache lifetime and gzip-compressed when the browser accepts it. Before, every page load fetched
// ~1 MB again: the embedded files have no modification time, so there was no revalidation either, and
// with login enabled they were "no-store". "private" keeps them out of shared caches. Other paths
// (index.html and the SPA routes) go to next unchanged.
func cacheAssets(static fs.FS, next http.Handler) http.Handler {
	var mu sync.Mutex
	gz := map[string][]byte{} // compressed bundles, made on first request (the files never change)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		if !strings.HasPrefix(name, "assets/") || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
			next.ServeHTTP(w, r)
			return
		}
		data, err := fs.ReadFile(static, name)
		if err != nil {
			next.ServeHTTP(w, r) // 404 from the file server
			return
		}
		h := w.Header()
		h.Set("Cache-Control", "private, max-age=31536000, immutable")
		h.Set("Vary", "Accept-Encoding")
		if ct := mime.TypeByExtension(path.Ext(name)); ct != "" {
			h.Set("Content-Type", ct)
		}
		if compressible(name) && acceptsGzip(r) {
			mu.Lock()
			z, ok := gz[name]
			if !ok {
				z = gzipBytes(data)
				gz[name] = z
			}
			mu.Unlock()
			if len(z) < len(data) {
				h.Set("Content-Encoding", "gzip")
				data = z
			}
		}
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(data))
	})
}

func compressible(name string) bool {
	switch path.Ext(name) {
	case ".js", ".css", ".svg", ".json", ".html", ".map", ".txt":
		return true
	}
	return false
}

func acceptsGzip(r *http.Request) bool {
	if r.Header.Get("Range") != "" {
		return false
	}
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		enc, q, _ := strings.Cut(strings.TrimSpace(part), ";")
		if strings.TrimSpace(enc) == "gzip" && strings.ReplaceAll(strings.TrimSpace(q), " ", "") != "q=0" {
			return true
		}
	}
	return false
}

func gzipBytes(b []byte) []byte {
	var buf bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	_, _ = zw.Write(b)
	_ = zw.Close()
	return buf.Bytes()
}
