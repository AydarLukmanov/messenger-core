package network

import (
	"strings"
	"sync"
	"time"
)

// PresenceRegistry keeps what the networks push about people right now, in memory only: who is
// online (Telegram user status), who is typing (Telegram), our own @handles and the unread-mention
// counts Telegram reports for its dialogs. Live changes go to the browser as "presence" events.
type PresenceRegistry struct {
	mu       sync.Mutex
	online   map[string]OnlineState // chatID ->
	typing   map[string]TypingState // chatID ->
	mentions map[string]int         // chatID -> Telegram's unread_mentions_count at dialog sync
	selfTags map[string][]string    // account -> lower-case "@handle"s
}

// OnlineState: Until (unix s) is when "online" lapses without news; LastSeen is the last time seen online.
type OnlineState struct {
	ChatID   string `json:"chatId"`
	Online   bool   `json:"online"`
	Until    int64  `json:"until,omitempty"`
	LastSeen int64  `json:"lastSeen,omitempty"`
}

// TypingState: Who is empty in private chats; Action is "typing", "recording a voice message"…; Until in unix ms.
type TypingState struct {
	ChatID string `json:"chatId"`
	Who    string `json:"who,omitempty"`
	Action string `json:"action"`
	Until  int64  `json:"until"`
}

var Presence = &PresenceRegistry{
	online:   map[string]OnlineState{},
	typing:   map[string]TypingState{},
	mentions: map[string]int{},
	selfTags: map[string][]string{},
}

const typingFor = 6 * time.Second // Telegram repeats the action every ~5 s while it lasts

func (p *PresenceRegistry) SetOnline(hub *Hub, st OnlineState) {
	p.mu.Lock()
	old, had := p.online[st.ChatID]
	p.online[st.ChatID] = st
	p.mu.Unlock()
	if !had || old.Online != st.Online || old.LastSeen != st.LastSeen || old.Until != st.Until {
		if hub != nil {
			hub.Publish("presence", map[string]any{"online": st})
		}
	}
}

// SetTyping records an action (action "" = stopped) and tells the browser.
func (p *PresenceRegistry) SetTyping(hub *Hub, chatID, who, action string) {
	st := TypingState{ChatID: chatID, Who: who, Action: action}
	p.mu.Lock()
	if action == "" {
		delete(p.typing, chatID)
	} else {
		st.Until = time.Now().Add(typingFor).UnixMilli()
		p.typing[chatID] = st
	}
	p.mu.Unlock()
	if hub != nil {
		hub.Publish("presence", map[string]any{"typing": st})
	}
}

func (p *PresenceRegistry) SetMentions(chatID string, n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if n > 0 {
		p.mentions[chatID] = n
	} else {
		delete(p.mentions, chatID)
	}
}

func (p *PresenceRegistry) TgMentions() map[string]int {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make(map[string]int, len(p.mentions))
	for k, v := range p.mentions {
		out[k] = v
	}
	return out
}

// SetHandles records how an account's user is @-mentioned (e.g. a Telegram username).
func (p *PresenceRegistry) SetHandles(account string, handles ...string) {
	var hs []string
	for _, h := range handles {
		if h = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(h)), "@"); h != "" {
			hs = append(hs, "@"+h)
		}
	}
	p.mu.Lock()
	p.selfTags[account] = hs
	p.mu.Unlock()
}

func (p *PresenceRegistry) Handles(account string) []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.selfTags[account]...)
}

// Snapshot returns the current online states and the typing actions that have not lapsed.
func (p *PresenceRegistry) Snapshot() map[string]any {
	now := time.Now().UnixMilli()
	p.mu.Lock()
	defer p.mu.Unlock()
	online := make([]OnlineState, 0, len(p.online))
	for _, st := range p.online {
		online = append(online, st)
	}
	typing := []TypingState{}
	for id, st := range p.typing {
		if st.Until > now {
			typing = append(typing, st)
		} else {
			delete(p.typing, id)
		}
	}
	return map[string]any{"online": online, "typing": typing}
}
