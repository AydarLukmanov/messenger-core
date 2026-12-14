// Network plugins: each network (WhatsApp, Telegram, …) is a separate Go module that calls Register from
// its init(), like a database/sql driver. A build picks its networks by importing them (see README.md).
package network

import (
	"context"
	"fmt"
	"sort"
	"sync"

	"messenger/store"
)

// Driver describes a network plugin: how the app names it, where its sessions live, how to start an account.
type Driver struct {
	ID      string // "telegram": stored in accounts.json and in every chat row
	Prefix  string // account ID prefix: the first account is "tg", more are "tg2", "tg3"…
	Name    string // "Telegram"
	Letter  string // one-letter badge in lists ("T")
	Color   string // CSS color of the badge
	How     string // "Add account": how this network signs in
	Removes string // "Remove account": what removing does ("This logs this session out of Telegram")
	Order   int    // place in lists (smaller first)
	Single  bool   // at most one account
	Default bool   // a first run starts one (not yet signed in) account of it
	// Session lists the files of an account's login in data/, as base names and extensions: the
	// first account keeps base+ext, others get base-<id>+ext. They are deleted with the account.
	Session [][2]string
	// Limits: the longest text and caption one message takes (UTF-16 units, 0 = no limit), and
	// whether Send splits a longer text by itself (Outgoing shows how many messages it becomes).
	Limits Limits
	Splits bool
	// UI holds hints for the web UI (labels and flags the core UI reads by name; see web/src/core/nets.ts).
	UI map[string]any
	// New starts the client of one account. An error keeps the account listed as offline.
	New func(env Env) (Client, error)
}

// Env is what a network gets to run one account.
type Env struct {
	Ctx         context.Context // cancelled when the account is removed or the app stops
	ID          string          // account ID ("tg2")
	SessionPath string          // the account's first Session file
	DataDir     string
	LocalURL    string // this server on loopback, "http://127.0.0.1:8787" (OAuth callbacks)
	Store       *store.Store
	Hub         *Hub
	// Peers returns the clients of the other accounts of the same network (e.g. to share an OAuth client).
	Peers func() []Client
}

var (
	regMu   sync.RWMutex
	drivers = map[string]Driver{}
)

// Register adds a network. Call it from the plugin's init().
func Register(d Driver) {
	regMu.Lock()
	defer regMu.Unlock()
	if d.ID == "" || d.Prefix == "" || d.New == nil {
		panic("network.Register: ID, Prefix and New are required")
	}
	if _, dup := drivers[d.ID]; dup {
		panic(fmt.Sprintf("network.Register: %q registered twice", d.ID))
	}
	for _, o := range drivers {
		if o.Prefix == d.Prefix {
			panic(fmt.Sprintf("network.Register: prefix %q of %q is taken by %q", d.Prefix, d.ID, o.ID))
		}
	}
	if d.Name == "" {
		d.Name = d.ID
	}
	if d.Letter == "" {
		d.Letter = string([]rune(d.Name)[:1])
	}
	drivers[d.ID] = d
}

// DriverOf returns the registered network with this ID.
func DriverOf(id string) (Driver, bool) {
	regMu.RLock()
	defer regMu.RUnlock()
	d, ok := drivers[id]
	return d, ok
}

// Drivers lists the registered networks in display order.
func Drivers() []Driver {
	regMu.RLock()
	list := make([]Driver, 0, len(drivers))
	for _, d := range drivers {
		list = append(list, d)
	}
	regMu.RUnlock()
	sort.Slice(list, func(i, j int) bool {
		if list[i].Order != list[j].Order {
			return list[i].Order < list[j].Order
		}
		return list[i].ID < list[j].ID
	})
	return list
}
