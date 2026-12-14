package network

import (
	"sync"
	"time"
)

// SyncTracker remembers which accounts are busy fetching their history right now (WhatsApp's history
// sync after linking or reconnecting, Telegram's dialog list after connecting), so the UI can say
// "syncing…" instead of a bare "connected" while chats are still filling in. A sync either ends
// explicitly (End) or, for event-driven syncs that have no clear end (WhatsApp history chunks),
// expires a while after its last sign of life (Touch).
type SyncTracker struct {
	mu    sync.Mutex
	until map[string]time.Time // account ID → when the sync counts as over; zero time = until End()
	timer map[string]*time.Timer
	now   func() time.Time
}

// Syncs is the app-wide tracker (one process, one set of accounts).
var Syncs = NewSyncTracker()

func NewSyncTracker() *SyncTracker {
	return &SyncTracker{until: map[string]time.Time{}, timer: map[string]*time.Timer{}, now: time.Now}
}

// Active reports whether the account is syncing history now.
func (t *SyncTracker) Active(id string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, ok := t.until[id]
	return ok && (u.IsZero() || t.now().Before(u))
}

// Begin marks a sync that lasts until End is called.
func (t *SyncTracker) Begin(hub *Hub, id string) {
	t.mu.Lock()
	_, was := t.until[id]
	t.until[id] = time.Time{}
	t.stopTimer(id)
	t.mu.Unlock()
	if !was {
		publishStatus(hub)
	}
}

// End marks the account's sync as finished.
func (t *SyncTracker) End(hub *Hub, id string) {
	t.mu.Lock()
	_, was := t.until[id]
	delete(t.until, id)
	t.stopTimer(id)
	t.mu.Unlock()
	if was {
		publishStatus(hub)
	}
}

// Touch marks a sync that counts as over ttl after the last touch (unless Begin made it open-ended).
func (t *SyncTracker) Touch(hub *Hub, id string, ttl time.Duration) {
	t.mu.Lock()
	u, was := t.until[id]
	if was && u.IsZero() {
		t.mu.Unlock()
		return
	}
	t.until[id] = t.now().Add(ttl)
	t.stopTimer(id)
	t.timer[id] = time.AfterFunc(ttl, func() {
		t.mu.Lock()
		u, ok := t.until[id]
		over := ok && !u.IsZero() && !t.now().Before(u)
		if over {
			delete(t.until, id)
			delete(t.timer, id)
		}
		t.mu.Unlock()
		if over {
			publishStatus(hub)
		}
	})
	t.mu.Unlock()
	if !was {
		publishStatus(hub)
	}
}

func (t *SyncTracker) stopTimer(id string) {
	if tm := t.timer[id]; tm != nil {
		tm.Stop()
		delete(t.timer, id)
	}
}

func publishStatus(hub *Hub) {
	if hub != nil {
		hub.Publish("status", nil)
	}
}

// Kicker wakes an account's retry wait early ("Reconnect" in the UI) for clients whose run loop
// sleeps between attempts (Telegram).
type Kicker struct {
	mu sync.Mutex
	ch map[string]chan struct{}
}

var Kicks = &Kicker{ch: map[string]chan struct{}{}}

// C is the channel a retry wait selects on.
func (k *Kicker) C(id string) <-chan struct{} { return k.get(id) }

func (k *Kicker) get(id string) chan struct{} {
	k.mu.Lock()
	defer k.mu.Unlock()
	c := k.ch[id]
	if c == nil {
		c = make(chan struct{}, 1)
		k.ch[id] = c
	}
	return c
}

// Kick wakes the wait (at most one kick is kept until a wait takes it).
func (k *Kicker) Kick(id string) {
	select {
	case k.get(id) <- struct{}{}:
	default:
	}
}
