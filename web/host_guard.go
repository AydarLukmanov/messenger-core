// Host and peer guard: restricts access to loopback, Tailscale tailnet, and configured public hosts.
package web

import (
	"net/netip"
	"strings"
)

// The phone reaches this server through Tailscale Serve, set up once on this Mac with
//   tailscale serve --bg --http 8787 http://127.0.0.1:8787
// which serves http://<machine>.<tailnet>.ts.net:8787 to tailnet devices only and forwards to the
// loopback listener. So the server stays on 127.0.0.1; it only has to accept the ts.net Host name.

// Tailscale address ranges: only devices on the user's own tailnet come from these.
var (
	tailnetV4 = netip.MustParsePrefix("100.64.0.0/10")
	tailnetV6 = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

func isTailnetIP(a netip.Addr) bool {
	a = a.Unmap()
	return tailnetV4.Contains(a) || tailnetV6.Contains(a)
}

// publicHosts are extra host names (lowercase) served through a Cloudflare Tunnel, from PUBLIC_HOSTS
// in .env (comma-separated). cloudflared connects from loopback, so allowedPeer already admits it.
var publicHosts = map[string]bool{}

// SetPublicHosts registers comma-separated public hostnames and returns the total count.
func SetPublicHosts(s string) int {
	for _, h := range strings.Split(s, ",") {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			publicHosts[h] = true
		}
	}
	return len(publicHosts)
}

// allowedHost reports whether a Host/Origin hostname may talk to the server: loopback names, or
// (with tailnet on) Tailscale IPs and MagicDNS names (*.ts.net), which outside websites can't
// point at us, so DNS rebinding stays blocked.
func allowedHost(host string, tailnet bool) bool {
	host = strings.ToLower(strings.TrimSuffix(strings.Trim(host, "[]"), "."))
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	if publicHosts[host] {
		return true
	}
	if !tailnet {
		return false
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return isTailnetIP(ip)
	}
	return strings.HasSuffix(host, ".ts.net")
}

// allowedPeer reports whether the connection comes from this machine or a tailnet device.
func allowedPeer(remoteAddr string, tailnet bool) bool {
	ap, err := netip.ParseAddrPort(remoteAddr)
	if err != nil {
		return false
	}
	ip := ap.Addr().Unmap()
	return ip.IsLoopback() || tailnet && isTailnetIP(ip)
}
