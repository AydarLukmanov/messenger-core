// Account registry and lifecycle: accounts.json, starting each account through its network plugin
// (network.Register), adding and removing accounts, and their status for the UI.
package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"messenger/network"
	"messenger/store"
)

// An Account is one logged-in account of a network. Its ID is the network's prefix ("wa", "tg", …)
// for the first account and prefix+number ("tg2", "gm3"...) for more. Every chat ID starts with
// "<account id>:", so requests find their account by prefix.
type Account struct {
	ID      string
	Network string
	Client  network.Client

	cancel context.CancelFunc
}

// AccountOf returns the account ID of a chat ID ("tg2:u123" -> "tg2").
func AccountOf(chatID string) string {
	acct, _, _ := strings.Cut(chatID, ":")
	return acct
}

type accountEntry struct {
	ID       string         `json:"id"`
	Network  string         `json:"network"`
	Settings map[string]any `json:"settings,omitempty"` // network.Configurable
	// NoMarkRead is the old form of settings {"markRead": false} (Telegram), read once.
	NoMarkRead bool `json:"noMarkRead,omitempty"`
}

type Accounts struct {
	// LocalURL is this server on loopback ("http://127.0.0.1:8787"), passed to the networks (OAuth callbacks).
	LocalURL string

	ctx     context.Context
	dataDir string
	store   *store.Store
	hub     *network.Hub

	mu   sync.Mutex
	list []*Account
}

func New(ctx context.Context, dataDir string, st *store.Store, hub *network.Hub) *Accounts {
	return &Accounts{ctx: ctx, dataDir: dataDir, store: st, hub: hub}
}

func (a *Accounts) registryPath() string { return filepath.Join(a.dataDir, "accounts.json") }

// Load starts every saved account (the first run gets one account of each Default network).
func (a *Accounts) Load() error {
	var entries []accountEntry
	if b, err := os.ReadFile(a.registryPath()); err == nil {
		if err := json.Unmarshal(b, &entries); err != nil {
			return fmt.Errorf("%s: %w", a.registryPath(), err)
		}
	} else if os.IsNotExist(err) {
		for _, d := range network.Drivers() {
			if d.Default {
				entries = append(entries, accountEntry{ID: d.Prefix, Network: d.ID})
			}
		}
	} else {
		return err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, e := range entries {
		if e.NoMarkRead {
			if e.Settings == nil {
				e.Settings = map[string]any{}
			}
			e.Settings["markRead"] = false
		}
		acc := a.start(e.ID, e.Network)
		if o, ok := acc.Client.(*Offline); ok {
			o.settings = e.Settings // kept in accounts.json until the plugin is back
		}
		if c, ok := acc.Client.(network.Configurable); ok && len(e.Settings) > 0 {
			if err := c.ApplySettings(e.Settings); err != nil {
				log.Printf("account %s: settings: %v", e.ID, err)
			}
		}
		a.list = append(a.list, acc)
	}
	return a.save()
}

// save writes the registry. Call with a.mu held.
func (a *Accounts) save() error {
	entries := make([]accountEntry, len(a.list))
	for i, acc := range a.list {
		e := accountEntry{ID: acc.ID, Network: acc.Network}
		if c, ok := acc.Client.(network.Configurable); ok {
			e.Settings = c.Settings()
		} else if o, ok := acc.Client.(*Offline); ok {
			e.Settings = o.settings
		}
		entries[i] = e
	}
	b, _ := json.MarshalIndent(entries, "", "  ")
	return os.WriteFile(a.registryPath(), b, 0o600)
}

// sessionPaths are the files holding an account's login (the first account keeps the original names).
func (a *Accounts) sessionPaths(id string, d network.Driver) []string {
	var out []string
	for _, f := range d.Session {
		base, ext := f[0], f[1]
		if id != d.Prefix {
			base += "-" + id
		}
		out = append(out, filepath.Join(a.dataDir, base+ext))
	}
	return out
}

// start creates and runs the client of one account. A network that isn't in this build, or fails to
// start, gives an Offline account: it stays listed (and in accounts.json) with the reason. Call with a.mu held.
func (a *Accounts) start(id, net string) *Account {
	ctx, cancel := context.WithCancel(a.ctx)
	acc := &Account{ID: id, Network: net, cancel: cancel}
	d, ok := network.DriverOf(net)
	if !ok {
		acc.Client = &Offline{Reason: fmt.Errorf("the %s plugin isn't in this build", net)}
		return acc
	}
	env := network.Env{Ctx: ctx, ID: id, DataDir: a.dataDir, LocalURL: a.LocalURL, Store: a.store, Hub: a.hub, Peers: func() []network.Client { return a.peers(net, id) }}
	if paths := a.sessionPaths(id, d); len(paths) > 0 {
		env.SessionPath = paths[0]
	}
	c, err := d.New(env)
	if err != nil {
		log.Printf("%s[%s]: %v", net, id, err)
		acc.Client = &Offline{Reason: err}
		return acc
	}
	acc.Client = c
	return acc
}

// peers returns the clients of the other accounts of a network.
func (a *Accounts) peers(net, self string) []network.Client {
	var out []network.Client
	for _, acc := range a.List() {
		if acc.Network == net && acc.ID != self {
			out = append(out, acc.Client)
		}
	}
	return out
}

// Add creates a new, not yet logged in account.
func (a *Accounts) Add(net string) (*Account, error) {
	d, ok := network.DriverOf(net)
	if !ok {
		return nil, fmt.Errorf("unknown network %q", net)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	taken := map[string]bool{}
	for _, acc := range a.list {
		if d.Single && acc.Network == net {
			return nil, errors.New(d.Name + " is already connected")
		}
		taken[acc.ID] = true
	}
	id := d.Prefix
	for n := 2; taken[id]; n++ {
		id = d.Prefix + strconv.Itoa(n)
	}
	for _, p := range a.sessionPaths(id, d) {
		_ = os.Remove(p) // leftovers of an earlier account with this ID
	}
	acc := a.start(id, net)
	if c, ok := acc.Client.(*Offline); ok {
		acc.cancel()
		return nil, c.Reason
	}
	a.list = append(a.list, acc)
	if c, ok := acc.Client.(network.OnAdder); ok {
		c.OnAdded()
	}
	if err := a.save(); err != nil {
		return acc, err
	}
	a.hub.Publish("status", nil)
	return acc, nil
}

// Remove logs an account out, deletes its session and its stored chats.
func (a *Accounts) Remove(id string) error {
	a.mu.Lock()
	idx := -1
	for i, acc := range a.list {
		if acc.ID == id {
			idx = i
		}
	}
	if idx < 0 {
		a.mu.Unlock()
		return fmt.Errorf("no account %q", id)
	}
	acc := a.list[idx]
	a.list = append(a.list[:idx:idx], a.list[idx+1:]...)
	err := a.save()
	d, known := network.DriverOf(acc.Network)
	// A single-account network reuses its ID. Keep a replacement from starting until its
	// predecessor has stopped and its credential is gone.
	if d.Single {
		defer a.mu.Unlock()
	} else {
		a.mu.Unlock()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	acc.Client.Close(ctx)
	acc.cancel()
	if known {
		for _, p := range a.sessionPaths(acc.ID, d) {
			if rerr := os.Remove(p); rerr != nil && !os.IsNotExist(rerr) && err == nil {
				err = rerr
			}
		}
	}
	if derr := a.store.DeleteAccount(acc.ID); derr != nil && err == nil {
		err = derr
	}
	log.Printf("account %s (%s) removed", acc.ID, acc.Network)
	a.hub.Publish("status", nil)
	a.hub.Publish("chats", nil)
	return err
}

func (a *Accounts) List() []*Account {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]*Account(nil), a.list...)
}

// Get finds an account by ID. An empty ID with a network means the first account of that network.
func (a *Accounts) Get(id, net string) (*Account, error) {
	for _, acc := range a.List() {
		if (id != "" && acc.ID == id) || (id == "" && acc.Network == net) {
			if net != "" && acc.Network != net {
				return nil, fmt.Errorf("account %q is not a %s account", id, net)
			}
			return acc, nil
		}
	}
	if id == "" {
		return nil, fmt.Errorf("no %s account", net)
	}
	return nil, fmt.Errorf("no account %q", id)
}

// ForChat finds the account a chat belongs to.
func (a *Accounts) ForChat(chatID string) (*Account, error) {
	acc, err := a.Get(AccountOf(chatID), "")
	if err != nil {
		return nil, errors.New("this chat's account was removed")
	}
	return acc, nil
}

// CloseAll disconnects on shutdown (sessions stay valid).
func (a *Accounts) CloseAll() {
	for _, acc := range a.List() {
		if c, ok := acc.Client.(network.Disconnecter); ok {
			c.Disconnect()
		}
	}
}

// ApplySettings changes settings of an account (network.Configurable) and saves them.
func (a *Accounts) ApplySettings(id string, settings map[string]any) error {
	a.mu.Lock()
	var c network.Configurable
	for _, acc := range a.list {
		if acc.ID == id {
			c, _ = acc.Client.(network.Configurable)
		}
	}
	if c == nil {
		a.mu.Unlock()
		return fmt.Errorf("account %q has no settings", id)
	}
	err := c.ApplySettings(settings)
	if err == nil {
		err = a.save()
	}
	a.mu.Unlock()
	if err == nil {
		a.hub.Publish("status", nil)
	}
	return err
}

// Status describes an account for the UI: its state, card in the account dialog and capabilities.
func (acc *Account) Status() map[string]any {
	st := map[string]any{"id": acc.ID, "network": acc.Network, "label": acc.Client.Label(), "state": "connected"}
	if c, ok := acc.Client.(network.StatusReporter); ok {
		s := c.AccountStatus()
		for k, v := range s.Extra {
			st[k] = v
		}
		st["state"] = s.State
		if s.StateLabel != "" {
			st["stateLabel"] = s.StateLabel
		}
		if s.Error != "" {
			st["error"] = s.Error
		}
	}
	if c, ok := acc.Client.(network.Configurable); ok {
		st["settings"] = c.Settings()
	}
	if c, ok := acc.Client.(network.Carder); ok {
		if card := c.Card(false); card != nil {
			st["card"] = card
		}
		if card := c.Card(true); card != nil {
			st["infoCard"] = card
		}
	}
	st["caps"] = Caps(acc.Client)
	if network.Syncs.Active(acc.ID) {
		st["syncing"] = true
	}
	return st
}

// Caps lists what an account's network can do (its optional interfaces), for the UI.
func Caps(c network.Client) []string {
	var caps []string
	add := func(ok bool, name string) {
		if ok {
			caps = append(caps, name)
		}
	}
	_, ok := c.(network.ImageSender)
	add(ok, "images")
	_, ok = c.(network.FileSender)
	add(ok, "files")
	_, ok = c.(network.VoiceSender)
	add(ok, "voice")
	_, ok = c.(network.Reactor)
	add(ok, "react")
	_, ok = c.(network.Editor)
	add(ok, "edit")
	_, ok = c.(network.NoQuotes)
	add(!ok, "reply")
	_, ok = c.(network.Deleter)
	add(ok, "delete")
	_, ok = c.(network.Forwarder)
	add(ok, "forward")
	_, ok = c.(network.ChatManager)
	add(ok, "manage")
	_, ok = c.(network.MsgPinner)
	add(ok, "pin")
	_, ok = c.(network.PinLister)
	add(ok, "pins")
	_, ok = c.(network.MentionLister)
	add(ok, "mentions")
	_, ok = c.(network.PollClient)
	add(ok, "polls")
	_, ok = c.(network.ContactSource)
	add(ok, "contacts")
	_, ok = c.(network.ChatInfoSource)
	add(ok, "chatinfo")
	_, ok = c.(network.AvatarSource)
	add(ok, "avatar")
	_, ok = c.(network.MentionResolver)
	add(ok, "mentionnames")
	_, ok = c.(network.Emailer)
	add(ok, "email")
	_, ok = c.(network.StickerSource)
	add(ok, "stickers")
	_, ok = c.(network.Reconnecter)
	add(ok, "reconnect")
	_, ok = c.(network.TopicLister)
	add(ok, "topics")
	return caps
}

// Offline stands in for an account whose network plugin isn't in this build or couldn't start.
type Offline struct {
	Reason   error
	settings map[string]any
}

func (o *Offline) Label() string { return "" }
func (o *Offline) Send(context.Context, string, string, int, string) (store.Message, error) {
	return store.Message{}, o.Reason
}
func (o *Offline) DownloadMedia(context.Context, store.Message, io.Writer) error { return o.Reason }
func (o *Offline) Close(context.Context)                                         {}
func (o *Offline) Reconnect() error                                              { return o.Reason }
func (o *Offline) AccountStatus() network.Status {
	return network.Status{State: "error", Error: o.Reason.Error()}
}
