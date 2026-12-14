// Tests for start-up helpers (the loopback URL OAuth sign-ins come back to).
package app

import "testing"

func TestLocalURL(t *testing.T) {
	if got := localURL("127.0.0.1:8787"); got != "http://127.0.0.1:8787" {
		t.Fatalf("default: %s", got)
	}
	if got := localURL(":8787"); got != "http://127.0.0.1:8787" {
		t.Fatalf("any addr: %s", got)
	}
}
