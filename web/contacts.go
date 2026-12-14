// New chat, contacts, chat info, chat avatars, and new-email HTTP handlers.
package web

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"messenger/accounts"
	"messenger/network"
)

func init() { network.FetchURL = fetchURL }

func (s *Server) contactRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/contacts", s.contacts)
	mux.HandleFunc("POST /api/contacts/open", s.openContact)
	mux.HandleFunc("GET /api/chats/{id}/info", s.chatInfo)
	mux.HandleFunc("GET /api/chats/{id}/avatar", s.chatAvatar)
	mux.HandleFunc("GET /api/chats/{id}/mention-names", s.mentionNames)
	mux.HandleFunc("POST /api/compose", s.compose)
}

// contacts searches every connected account (or one) at once; an account that fails or is
// slow is reported in "errors" and doesn't hold up the others.
func (s *Server) contacts(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	only := r.URL.Query().Get("account")
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	var (
		mu   sync.Mutex
		wg   sync.WaitGroup
		out  = []network.Contact{}
		errs = map[string]string{}
	)
	for _, acc := range s.Accts.List() {
		src, ok := acc.Client.(network.ContactSource)
		if !ok || (only != "" && acc.ID != only) {
			continue
		}
		wg.Add(1)
		go func(acc *accounts.Account, src network.ContactSource) {
			defer wg.Done()
			list, err := src.Contacts(ctx, q)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs[acc.ID] = err.Error()
			}
			for _, c := range list {
				c.Account, c.Network = acc.ID, acc.Network
				out = append(out, c)
			}
		}(acc, src)
	}
	wg.Wait()
	rankContacts(out, q)
	if len(out) > 300 {
		out = out[:300]
	}
	writeJSON(w, map[string]any{"contacts": out, "errors": errs})
}

// rankContacts puts address-book matches before global ones, names starting with q first.
func rankContacts(list []network.Contact, q string) {
	q = strings.ToLower(q)
	score := func(c network.Contact) int {
		n := 0
		if c.Global {
			n += 4
		}
		if c.Disabled {
			n += 8
		}
		if q != "" && !strings.HasPrefix(strings.ToLower(c.Name), q) {
			n++
		}
		return n
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := score(list[i]), score(list[j])
		if a != b {
			return a < b
		}
		return strings.ToLower(list[i].Name) < strings.ToLower(list[j].Name)
	})
}

func (s *Server) openContact(w http.ResponseWriter, r *http.Request) {
	var body struct{ Account, ID, Name string }
	if err := readJSON(r, &body); err != nil || body.Account == "" || body.ID == "" {
		http.Error(w, "account and id are required", http.StatusBadRequest)
		return
	}
	acc, err := s.Accts.Get(body.Account, "")
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	src, ok := acc.Client.(network.ContactSource)
	if !ok {
		http.Error(w, "new chats can't be started on "+acc.Network+" here", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	chatID, err := src.OpenContact(ctx, body.ID, strings.TrimSpace(body.Name))
	if err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	c, err := s.Store.Chat(chatID)
	if err == nil {
		note(r, "chatId", chatID)
		s.Hub.Publish("chats", nil) // a new chat: other open tabs list it too
	}
	reply(w, c, err, http.StatusInternalServerError)
}

func (s *Server) chatInfo(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	c, err := s.Store.Chat(id)
	if err != nil {
		// a person's profile with no chat stored yet (opened from an @mention): ask the network
		acc, aerr := s.Accts.ForChat(id)
		if aerr != nil || !s.profileOnly(id) {
			http.Error(w, "no such chat", http.StatusNotFound)
			return
		}
		c.ID, c.Network, c.Account, c.Name = id, acc.Network, acc.ID, r.URL.Query().Get("name")
	}
	d := network.ChatDetails{ID: c.ID, Network: c.Network, Account: c.Account, Name: c.Name, IsGroup: c.IsGroup}
	d.Media, d.Messages, d.FirstTS = s.Store.ChatStats(id)
	if src, err := clientOf[network.ChatInfoSource](s, id, ""); err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		if err := src.ChatInfo(ctx, id, &d); err != nil {
			log.Printf("%v: chat info %s: %v", src, id, err)
			d.Note = "Some details couldn't be loaded: " + err.Error()
		}
	}
	writeJSON(w, d)
}

// profileOnly tells whether chatID is a person whose profile may be shown without a stored chat
// (people @mentioned in groups; network.PersonChecker).
func (s *Server) profileOnly(chatID string) bool {
	c, err := clientOf[network.PersonChecker](s, chatID, "")
	return err == nil && c.PersonChat(chatID)
}

// mentionNames: GET /api/chats/{id}/mention-names?n=123,456 → {"123": {name, chatId, …}} for the
// "@<number>" mentions in a chat's messages that the network knows (WhatsApp).
func (s *Server) mentionNames(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	out := map[string]network.Contact{}
	src, err := clientOf[network.MentionResolver](s, id, "")
	if err != nil {
		writeJSON(w, out)
		return
	}
	nums := strings.Split(r.URL.Query().Get("n"), ",")
	if len(nums) > 50 {
		nums = nums[:50]
	}
	acc, _ := s.Accts.ForChat(id)
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	for n, c := range src.MentionNames(ctx, id, nums) {
		c.Account, c.Network = acc.ID, acc.Network
		out[n] = c
	}
	writeJSON(w, out)
}

// avatarTTL is how long a downloaded profile picture (or the fact that there is none) is kept.
const avatarTTL = 24 * time.Hour

func (s *Server) chatAvatar(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.Store.Chat(id); err != nil && !s.profileOnly(id) {
		http.Error(w, "no such chat", http.StatusNotFound)
		return
	}
	path := s.mediaPath(id, "\x00avatar")
	fresh := func(p string) bool {
		st, err := os.Stat(p)
		return err == nil && time.Since(st.ModTime()) < avatarTTL
	}
	if fresh(path + ".none") {
		http.Error(w, network.ErrNoAvatar.Error(), http.StatusNotFound)
		return
	}
	if !fresh(path) {
		src, err := clientOf[network.AvatarSource](s, id, "this network has no profile pictures")
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		err = s.download(path, func(out io.Writer) error { return src.Avatar(ctx, id, out) })
		if errors.Is(err, network.ErrNoAvatar) {
			_ = os.WriteFile(path+".none", nil, 0o600)
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		if err != nil {
			if _, serr := os.Stat(path); serr != nil { // keep showing an outdated picture rather than none
				http.Error(w, err.Error(), statusUpstream)
				return
			}
		}
	}
	h := w.Header()
	h.Set("Cache-Control", "private, max-age=3600")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	f, err := os.Open(path)
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	defer f.Close()
	head := make([]byte, 512)
	n, _ := io.ReadFull(f, head)
	typ := http.DetectContentType(head[:n])
	if !strings.HasPrefix(typ, "image/") {
		http.Error(w, "not a picture", http.StatusNotFound)
		return
	}
	h.Set("Content-Type", typ)
	_, _ = f.Seek(0, io.SeekStart)
	_, _ = io.Copy(w, f)
}

// fetchURL downloads a public picture URL (WhatsApp/Zalo profile pictures) into w.
func fetchURL(ctx context.Context, u string, w io.Writer) error {
	if !strings.HasPrefix(u, "https://") {
		return network.ErrNoAvatar // only the networks' own CDNs (https) are fetched
	}
	pu, err := url.Parse(u)
	if err != nil {
		return network.ErrNoAvatar
	}
	if err := checkPreviewURL(pu); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "GET", pu.String(), nil)
	if err != nil {
		return err
	}
	resp, err := lpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("picture download: HTTP %d", resp.StatusCode)
	}
	_, err = io.Copy(w, io.LimitReader(resp.Body, 10<<20))
	return err
}

// compose sends a new email from an email account (network.Emailer) and, once its sync has picked up
// the sent copy, returns its thread.
func (s *Server) compose(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Account, Subject, Body string
		To, Cc                 string
	}
	if err := readJSON(r, &body); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	acc, err := s.Accts.Get(body.Account, "")
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	gm, ok := acc.Client.(network.Emailer)
	if !ok {
		http.Error(w, "not an email account (or it isn't ready)", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	msgID, err := gm.Compose(ctx, body.To, body.Cc, body.Subject, body.Body)
	if err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	note(r, "msgId", msgID)
	// the sync usually stores the sent copy within a few seconds of the poke
	for i := 0; i < 20; i++ {
		if chatID := s.Store.ChatOfMessage(acc.ID, msgID); chatID != "" {
			c, err := s.Store.Chat(chatID)
			if err == nil {
				writeJSON(w, map[string]any{"ok": true, "chat": c})
				return
			}
		}
		select {
		case <-r.Context().Done():
			return
		case <-time.After(time.Second):
		}
	}
	writeJSON(w, map[string]any{"ok": true, "pending": true})
}
