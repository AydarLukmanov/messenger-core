// Public PWA asset routes: web manifest, icons, and minimal service worker served before login.
package web

import (
	"io/fs"
	"net/http"
	"path"
)

// pwaFiles are the files that make the app installable (web/public → web/dist root): the manifest, its icons
// and the minimal service worker (no caching; notifications only). They are not secret, and browsers fetch
// some of them without the session cookie (the manifest and its icons), so they are served before the login check.
var pwaFiles = []string{
	"manifest.webmanifest", "sw.js",
	"favicon.svg", "favicon-32.png", "apple-touch-icon.png",
	"icon-192.png", "icon-512.png", "icon-maskable-512.png",
}

// routePWA serves pwaFiles from static on the public router.
func routePWA(root *http.ServeMux, static fs.FS) {
	h := pwaHandler(static)
	for _, p := range pwaFiles {
		root.Handle("GET /"+p, h)
	}
}

func pwaHandler(static fs.FS) http.Handler {
	files := http.FileServerFS(static)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := path.Base(r.URL.Path)
		if _, err := fs.Stat(static, name); err != nil {
			http.NotFound(w, r)
			return
		}
		switch path.Ext(name) {
		case ".webmanifest":
			w.Header().Set("Content-Type", "application/manifest+json")
		case ".js":
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		}
		// revalidate every time, so a new build's service worker / icons are picked up
		w.Header().Set("Cache-Control", "no-cache")
		files.ServeHTTP(w, r)
	})
}
