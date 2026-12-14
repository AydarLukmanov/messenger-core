// Tests for host and peer access checks (loopback, Tailscale, public hosts).
package web

import "testing"

func TestAllowedHostAndPeer(t *testing.T) {
	hosts := []struct {
		host    string
		tailnet bool
		want    bool
	}{
		{"127.0.0.1", false, true}, {"localhost", false, true}, {"[::1]", false, true},
		{"myhost.tail0000.ts.net", false, false}, {"myhost.tail0000.ts.net", true, true},
		{"100.64.0.10", true, true}, {"192.168.1.5", true, false}, {"evil.com", true, false},
		{"ts.net.evil.com", true, false},
	}
	SetPublicHosts(" M-abc.example.com ,")
	defer func() { publicHosts = map[string]bool{} }()
	hosts = append(hosts, struct {
		host    string
		tailnet bool
		want    bool
	}{"m-abc.example.com", false, true}, struct {
		host    string
		tailnet bool
		want    bool
	}{"x.example.com", true, false})
	for _, c := range hosts {
		if got := allowedHost(c.host, c.tailnet); got != c.want {
			t.Errorf("allowedHost(%q, %v) = %v", c.host, c.tailnet, got)
		}
	}
	peers := []struct {
		addr    string
		tailnet bool
		want    bool
	}{
		{"127.0.0.1:5000", false, true}, {"[::1]:5000", false, true}, {"100.64.0.20:5000", false, false},
		{"100.64.0.20:5000", true, true}, {"192.168.1.5:5000", true, false}, {"[fd7a:115c:a1e0::1]:5", true, true},
	}
	for _, c := range peers {
		if got := allowedPeer(c.addr, c.tailnet); got != c.want {
			t.Errorf("allowedPeer(%q, %v) = %v", c.addr, c.tailnet, got)
		}
	}
}
