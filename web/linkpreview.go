// Link previews: SSRF-guarded OpenGraph/HTML metadata fetcher and cached preview image proxy.
package web

import (
	"context"
	"errors"
	"fmt"
	"html"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	xhtml "golang.org/x/net/html"
	"golang.org/x/net/html/atom"
	"golang.org/x/net/html/charset"
)

const (
	lpTimeout     = 8 * time.Second
	lpMaxHTML     = 1 << 20 // bytes of a page read to find its <head>
	lpMaxImage    = 3 << 20
	lpTTL         = 6 * time.Hour
	lpFailTTL     = 10 * time.Minute
	lpMaxEntries  = 2000
	lpMaxRedirect = 5
	lpUserAgent   = "Mozilla/5.0 (compatible; MessengerLinkPreview/1.0; like TwitterBot)"
)

// LinkPreview is what a chat shows under a message with a link.
type LinkPreview struct {
	URL         string `json:"url"` // the page, after redirects
	SiteName    string `json:"siteName,omitempty"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	HasImage    bool   `json:"hasImage,omitempty"`
	image       string // absolute URL of the og:image
}

type lpEntry struct {
	p       *LinkPreview
	err     error
	expires time.Time
	done    chan struct{} // closed when the fetch finished
}

type lpCache struct {
	mu sync.Mutex
	m  map[string]*lpEntry
}

var linkPreviews = &lpCache{m: map[string]*lpEntry{}}

// lpAllowPrivate lets tests fetch from httptest servers on 127.0.0.1.
var lpAllowPrivate = false

// get returns the cached preview of u or fetches it (one fetch per URL at a time).
func (c *lpCache) get(ctx context.Context, u string) (*LinkPreview, error) {
	c.mu.Lock()
	e := c.m[u]
	if e != nil {
		select {
		case <-e.done:
			if time.Now().After(e.expires) {
				e = nil
			}
		default:
		}
	}
	if e == nil {
		if len(c.m) >= lpMaxEntries {
			c.sweep()
		}
		e = &lpEntry{done: make(chan struct{})}
		c.m[u] = e
		go func() {
			fctx, cancel := context.WithTimeout(context.Background(), lpTimeout)
			defer cancel()
			p, err := fetchLinkPreview(fctx, u)
			ttl := lpTTL
			if err != nil {
				ttl = lpFailTTL
			}
			c.mu.Lock()
			e.p, e.err, e.expires = p, err, time.Now().Add(ttl)
			c.mu.Unlock()
			close(e.done)
		}()
	}
	c.mu.Unlock()
	select {
	case <-e.done:
		c.mu.Lock()
		defer c.mu.Unlock()
		return e.p, e.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// sweep drops expired entries, or everything finished when that isn't enough. Caller holds mu.
func (c *lpCache) sweep() {
	now := time.Now()
	for k, e := range c.m {
		select {
		case <-e.done:
			if now.After(e.expires) {
				delete(c.m, k)
			}
		default:
		}
	}
	if len(c.m) < lpMaxEntries*3/4 {
		return
	}
	for k, e := range c.m {
		select {
		case <-e.done:
			delete(c.m, k)
		default:
		}
	}
}

// lpBlocked lists address ranges that are never fetched besides what netip's Is* methods cover.
var lpBlocked = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // CGNAT, Tailscale
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b::/96"), // NAT64 can reach IPv4 private ranges
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("::/96"),     // IPv4-compatible (::127.0.0.1)
	netip.MustParsePrefix("2002::/16"), // 6to4: embeds an IPv4 address
	netip.MustParsePrefix("2001::/32"), // Teredo
	netip.MustParsePrefix("100::/64"),  // discard-only
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("fd7a:115c:a1e0::/48"), // Tailscale
}

// publicIP reports whether a is an address on the public internet.
func publicIP(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsValid() || a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() ||
		a.IsMulticast() || a.IsInterfaceLocalMulticast() || a.IsUnspecified() || !a.IsGlobalUnicast() {
		return false
	}
	for _, p := range lpBlocked {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

var lpPorts = map[string]bool{"": true, "80": true, "443": true, "8080": true, "8443": true}

// checkPreviewURL rejects URLs that a preview must not fetch (scheme, port, credentials, IP literals in private ranges).
func checkPreviewURL(u *url.URL) error {
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("only http and https links have previews")
	}
	if u.User != nil || u.Hostname() == "" {
		return errors.New("bad link")
	}
	if !lpAllowPrivate && !lpPorts[u.Port()] {
		return errors.New("unusual port")
	}
	h := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if !lpAllowPrivate && (h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") ||
		strings.HasSuffix(h, ".internal") || strings.HasSuffix(h, ".ts.net") || !strings.Contains(h, ".") && net.ParseIP(h) == nil) {
		return errors.New("local address")
	}
	if a, err := netip.ParseAddr(h); err == nil && !lpAllowPrivate && !publicIP(a) {
		return errors.New("private address")
	}
	return nil
}

// lpClient connects only to public addresses: the check runs on the resolved IP of each
// connection, so DNS tricks and redirects to internal hosts fail too.
var lpClient = &http.Client{
	Timeout: lpTimeout,
	Transport: &http.Transport{
		Proxy: nil, // a proxy would hide the real destination from the check
		DialContext: (&net.Dialer{
			Timeout: 5 * time.Second,
			Control: func(network, address string, _ syscall.RawConn) error {
				ap, err := netip.ParseAddrPort(address)
				if err != nil {
					return err
				}
				if !lpAllowPrivate && !publicIP(ap.Addr()) {
					return fmt.Errorf("blocked address %s", ap.Addr())
				}
				return nil
			},
		}).DialContext,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 6 * time.Second,
		MaxIdleConns:          10,
		IdleConnTimeout:       30 * time.Second,
	},
	CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) >= lpMaxRedirect {
			return errors.New("too many redirects")
		}
		return checkPreviewURL(r.URL)
	},
}

func lpGet(ctx context.Context, u, accept string) (*http.Response, error) {
	pu, err := url.Parse(u)
	if err != nil {
		return nil, err
	}
	if err := checkPreviewURL(pu); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, "GET", pu.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", lpUserAgent)
	req.Header.Set("Accept", accept)
	req.Header.Set("Accept-Language", "en,*;q=0.5")
	resp, err := lpClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return resp, nil
}

func fetchLinkPreview(ctx context.Context, u string) (*LinkPreview, error) {
	resp, err := lpGet(ctx, u, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	ct := resp.Header.Get("Content-Type")
	mt, _, _ := mime.ParseMediaType(ct)
	if mt != "text/html" && mt != "application/xhtml+xml" {
		return nil, errors.New("not a web page")
	}
	body, err := charset.NewReader(io.LimitReader(resp.Body, lpMaxHTML), ct)
	if err != nil {
		return nil, err
	}
	p := parseLinkPreview(body, resp.Request.URL)
	if p.Title == "" && p.Description == "" {
		return nil, errors.New("no preview")
	}
	return p, nil
}

// parseLinkPreview reads OpenGraph / Twitter card / plain HTML metadata from a page's head.
func parseLinkPreview(r io.Reader, base *url.URL) *LinkPreview {
	meta := map[string]string{}
	var title strings.Builder
	inTitle := false
	z := xhtml.NewTokenizer(r)
loop:
	for {
		switch z.Next() {
		case xhtml.ErrorToken:
			break loop
		case xhtml.StartTagToken, xhtml.SelfClosingTagToken:
			name, hasAttr := z.TagName()
			switch atom.Lookup(name) {
			case atom.Body:
				break loop
			case atom.Title:
				inTitle = title.Len() == 0
			case atom.Meta:
				var key, content string
				for hasAttr {
					var k, v []byte
					k, v, hasAttr = z.TagAttr()
					switch string(k) {
					case "property", "name", "itemprop":
						if key == "" {
							key = strings.ToLower(strings.TrimSpace(string(v)))
						}
					case "content":
						content = string(v)
					}
				}
				if key != "" && content != "" {
					if _, seen := meta[key]; !seen {
						meta[key] = content
					}
				}
			}
		case xhtml.TextToken:
			if inTitle {
				title.Write(z.Text())
			}
		case xhtml.EndTagToken:
			name, _ := z.TagName()
			switch atom.Lookup(name) {
			case atom.Title:
				inTitle = false
			case atom.Head:
				break loop
			}
		}
	}
	first := func(keys ...string) string {
		for _, k := range keys {
			if v := lpClean(meta[k]); v != "" {
				return v
			}
		}
		return ""
	}
	p := &LinkPreview{
		URL:         base.String(),
		SiteName:    lpCut(first("og:site_name", "application-name"), 80),
		Title:       lpCut(first("og:title", "twitter:title", "name"), 200),
		Description: lpCut(first("og:description", "twitter:description", "description"), 300),
	}
	if p.Title == "" {
		p.Title = lpCut(lpClean(title.String()), 200)
	}
	if img := first("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src", "image"); img != "" {
		if iu, err := base.Parse(img); err == nil && (iu.Scheme == "http" || iu.Scheme == "https") {
			p.image, p.HasImage = iu.String(), true
		}
	}
	if p.SiteName == "" {
		p.SiteName = strings.TrimPrefix(base.Hostname(), "www.")
	}
	return p
}

func lpClean(s string) string {
	return strings.Join(strings.Fields(html.UnescapeString(s)), " ")
}

func lpCut(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return strings.TrimSpace(string(r[:n-1])) + "…"
}

// previewURL reads and checks the ?url= parameter.
func previewURL(w http.ResponseWriter, r *http.Request) (string, bool) {
	raw := strings.TrimSpace(r.URL.Query().Get("url"))
	u, err := url.Parse(raw)
	if err == nil && len(raw) <= 2048 {
		err = checkPreviewURL(u)
	} else if err == nil {
		err = errors.New("link too long")
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return "", false
	}
	u.Fragment = ""
	return u.String(), true
}

func (s *Server) linkPreview(w http.ResponseWriter, r *http.Request) {
	u, ok := previewURL(w, r)
	if !ok {
		return
	}
	p, err := linkPreviews.get(r.Context(), u)
	if err != nil {
		// no preview is a normal answer, not an error the UI should show
		w.Header().Set("Cache-Control", "private, max-age=600")
		writeJSON(w, map[string]any{})
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=21600")
	writeJSON(w, p)
}

var lpImageTypes = map[string]bool{"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true, "image/avif": true}

// linkPreviewImage serves the preview picture of a page (cached in MediaDir).
func (s *Server) linkPreviewImage(w http.ResponseWriter, r *http.Request) {
	u, ok := previewURL(w, r)
	if !ok {
		return
	}
	p, err := linkPreviews.get(r.Context(), u)
	if err != nil || !p.HasImage {
		http.Error(w, "no picture", http.StatusNotFound)
		return
	}
	path := s.mediaPath("linkpreview", p.image)
	if _, err := os.Stat(path); err != nil {
		ctx, cancel := context.WithTimeout(r.Context(), lpTimeout)
		defer cancel()
		err := s.download(path, func(out io.Writer) error {
			resp, err := lpGet(ctx, p.image, "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9")
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			data, err := io.ReadAll(io.LimitReader(resp.Body, lpMaxImage+1))
			if err != nil {
				return err
			}
			if len(data) > lpMaxImage {
				return errors.New("picture too large")
			}
			if !lpImageTypes[http.DetectContentType(data)] && !lpImageTypes[sniffAVIF(data)] {
				return errors.New("not a picture")
			}
			_, err = out.Write(data)
			return err
		})
		if err != nil {
			http.Error(w, "picture: "+err.Error(), statusUpstream)
			return
		}
	}
	f, err := os.Open(path)
	if err != nil {
		http.Error(w, "picture", http.StatusNotFound)
		return
	}
	defer f.Close()
	head := make([]byte, 512)
	n, _ := io.ReadFull(f, head)
	ct := http.DetectContentType(head[:n])
	if !lpImageTypes[ct] {
		ct = sniffAVIF(head[:n])
	}
	if ct == "" {
		http.Error(w, "not a picture", http.StatusNotFound)
		return
	}
	_, _ = f.Seek(0, io.SeekStart)
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "private, max-age=604800")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	st, _ := f.Stat()
	http.ServeContent(w, r, "", st.ModTime(), f)
}

// sniffAVIF recognizes AVIF, which http.DetectContentType doesn't know.
func sniffAVIF(b []byte) string {
	if len(b) >= 12 && string(b[4:8]) == "ftyp" && (string(b[8:12]) == "avif" || string(b[8:12]) == "avis") {
		return "image/avif"
	}
	return ""
}
