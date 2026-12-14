package network

import (
	"context"
	"errors"
	"io"
	"log"
	"strings"

	"messenger/store"
)

// Client is the connection of one account to its network. Every network plugin implements it; what
// only some of them can do is in the optional interfaces below, which callers ask for with a
// type assertion.
type Client interface {
	// Label tells the accounts of one network apart (phone number, name, email address).
	Label() string
	// Send sends a text message. topic is the Telegram forum topic to post into (ignored elsewhere).
	// replyTo is the ID of a message in the same chat to quote/reply to (empty for a normal message).
	Send(ctx context.Context, chatID, text string, topic int, replyTo string) (store.Message, error)
	// DownloadMedia writes the photo/video/audio/file of a stored message to w.
	DownloadMedia(ctx context.Context, m store.Message, w io.Writer) error
	// Close ends the session for good; called when the account is removed from the app.
	Close(ctx context.Context)
}

// NoQuotes marks a network whose chats can't quote a message (e.g. a support desk): Send, SendImage, … must
// get an empty replyTo, so a queued reply goes out as a plain message.
type NoQuotes interface {
	NoQuotedReplies()
}

// ImageSender sends a picture with an optional caption (WhatsApp, Telegram, Zalo).
type ImageSender interface {
	SendImage(ctx context.Context, chatID string, data []byte, mimeType, caption string, topic int, replyTo string) (store.Message, error)
}

// FileSender sends an arbitrary file (document) with an optional caption (Telegram, WhatsApp).
type FileSender interface {
	SendFile(ctx context.Context, chatID string, data []byte, name, mimeType, caption string, topic int, replyTo string) (store.Message, error)
}

// VoiceSender sends an Ogg/Opus voice note (Telegram, WhatsApp).
type VoiceSender interface {
	SendVoice(ctx context.Context, chatID string, ogg []byte, seconds int, levels []int, topic int, replyTo string) (store.Message, error)
}

// Reactor toggles our reaction on a message and returns the message's reactions (WhatsApp, Telegram, Zalo).
type Reactor interface {
	React(ctx context.Context, chatID, msgID, emoji string) ([]store.Reaction, error)
}

// Editor changes the text of one of our messages (Telegram).
type Editor interface {
	Edit(ctx context.Context, chatID, msgID, text string) error
}

// TopicLister lists the topics of a forum group (Telegram).
type TopicLister interface {
	Topics(ctx context.Context, chatID string) ([]store.Topic, error)
}

// HistoryFetcher loads a chat's recent messages from the network when it is opened (Telegram, Zalo groups).
type HistoryFetcher interface {
	FetchHistory(ctx context.Context, chatID string, topic int) error
}

// OlderFetcher loads messages older than message beforeID from the network and returns how many
// new ones it stored (Telegram, WhatsApp).
type OlderFetcher interface {
	FetchOlder(ctx context.Context, chatID string, topic int, beforeID string) (int, error)
}

// AroundFetcher loads a window of messages around a specific message ID from the network (Telegram).
type AroundFetcher interface {
	FetchAround(ctx context.Context, chatID string, topic int, msgID string) error
}

// ReadMarker marks a chat (or Telegram forum topic) as read on the server (Gmail, Telegram).
type ReadMarker interface {
	MarkRead(chatID string, topic int) error
}

// Deleter deletes messages of a chat on the network: only for this account, or for everyone.
// warning is set when the local delete should still happen but the network only partly agreed.
type Deleter interface {
	DeleteMessages(ctx context.Context, chatID string, ids []string, forEveryone bool) (warning string, err error)
}

// Forwarder forwards messages natively ("Forwarded" header / original media) to another chat of
// the same account and returns the new messages (Telegram, WhatsApp).
type Forwarder interface {
	Forward(ctx context.Context, fromChat string, ids []string, toChat string, topic int) ([]store.Message, error)
}

// ChatAction is what POST /api/chats/{id}/manage asks for.
type ChatAction struct {
	Kind   string // mute, unmute, pin, unpin, archive, unarchive, read, delete
	Until  int64  // mute: unix seconds when the mute ends; -1 or 0 = forever
	Revoke bool   // delete (Telegram private chats): also delete it for the other person
}

// ChatManager carries out chat actions on the network (Telegram, WhatsApp, Gmail).
type ChatManager interface {
	ManageChat(ctx context.Context, chatID string, a ChatAction) error
}

// ErrLocalOnly: the network has no such action; it is applied in this app only.
var ErrLocalOnly = errors.New("not supported by the network; applied in this app only")

// ErrNeedsLogin: the account can't reconnect on its own; the user has to sign in again.
var ErrNeedsLogin = errors.New("this account needs a new login: open the account to sign in")

// PinLister reads the pinned messages of a chat (of a forum topic if topic > 0) from the network, newest pin first (Telegram).
type PinLister interface {
	PinnedMessages(ctx context.Context, chatID string, topic int) ([]string, error)
}

// MsgPinner pins or unpins a message for everyone in the chat and records it in the store (Telegram, WhatsApp).
type MsgPinner interface {
	PinMessage(ctx context.Context, chatID, msgID string, unpin bool) error
}

// DateFetcher stores the messages around a point in time from the network (Telegram).
type DateFetcher interface {
	FetchAroundDate(ctx context.Context, chatID string, topic int, ts int64) error
}

// NewerFetcher stores the messages after a message from the network (Telegram).
type NewerFetcher interface {
	FetchNewer(ctx context.Context, chatID string, topic int, afterID string) error
}

// MentionLister lists the chat's messages the network itself counts as unread mentions of us (Telegram).
type MentionLister interface {
	UnreadMentionIDs(ctx context.Context, chatID string, topic int) ([]store.MsgRef, error)
}

// PollOption is one answer of a poll with its votes (when the network shows them).
type PollOption struct {
	Text    string `json:"text"`
	Voters  int    `json:"voters"`
	Chosen  bool   `json:"chosen,omitempty"`  // our vote
	Correct bool   `json:"correct,omitempty"` // quiz: the right answer (shown after voting)
}

// PollInfo is a poll as the UI draws it.
type PollInfo struct {
	Question string       `json:"question"`
	Options  []PollOption `json:"options"`
	Total    int          `json:"total"`
	Closed   bool         `json:"closed,omitempty"`
	Multiple bool         `json:"multiple,omitempty"`
	Quiz     bool         `json:"quiz,omitempty"`
	Public   bool         `json:"public,omitempty"` // voters are visible to everyone
	Voted    bool         `json:"voted,omitempty"`
	Results  bool         `json:"results,omitempty"` // per-option counts are known
	NoRevote bool         `json:"noRevote,omitempty"`
	Solution string       `json:"solution,omitempty"`
}

// PollClient reads a poll's current results and votes in it (Telegram).
type PollClient interface {
	Poll(ctx context.Context, chatID, msgID string) (PollInfo, error)
	Vote(ctx context.Context, chatID, msgID string, options []int) (PollInfo, error)
}

// Contact is someone a chat can be started with.
type Contact struct {
	Account  string `json:"account"`
	Network  string `json:"network"`
	ID       string `json:"id"` // network handle passed back to /api/contacts/open
	Name     string `json:"name"`
	Detail   string `json:"detail,omitempty"` // phone number, @username, "not on WhatsApp"…
	ChatID   string `json:"chatId,omitempty"` // the chat this opens (when known up front)
	IsGroup  bool   `json:"isGroup,omitempty"`
	Global   bool   `json:"global,omitempty"`   // found by a global search, not in the address book
	Disabled bool   `json:"disabled,omitempty"` // shown for information only (e.g. a number not on WhatsApp)
}

// ChatDetails is what the chat info panel shows.
type ChatDetails struct {
	ID          string         `json:"id"`
	Network     string         `json:"network"`
	Account     string         `json:"account"`
	Name        string         `json:"name"`
	IsGroup     bool           `json:"isGroup"`
	Phone       string         `json:"phone,omitempty"`
	Username    string         `json:"username,omitempty"`
	Email       string         `json:"email,omitempty"`
	About       string         `json:"about,omitempty"`
	Link        string         `json:"link,omitempty"` // t.me / wa.me link
	Bot         bool           `json:"bot,omitempty"`
	Channel     bool           `json:"channel,omitempty"` // Telegram broadcast channel
	MemberCount int            `json:"memberCount,omitempty"`
	Members     []Member       `json:"members,omitempty"`
	Media       map[string]int `json:"media"`    // stored messages per media kind
	Messages    int            `json:"messages"` // stored messages
	FirstTS     int64          `json:"firstTs,omitempty"`
	Note        string         `json:"note,omitempty"` // why some details are missing
}

// Member is one participant of a group chat (or an email thread).
type Member struct {
	Name      string `json:"name"`
	Detail    string `json:"detail,omitempty"`
	Admin     bool   `json:"admin,omitempty"`
	Me        bool   `json:"me,omitempty"`
	ContactID string `json:"contactId,omitempty"` // for /api/contacts/open (gmail: the address, for a new email)
}

// ContactSource lists contacts and opens chats with them (WhatsApp, Telegram, Zalo).
type ContactSource interface {
	// Contacts returns contacts matching q (all of them, up to a limit, when q is empty).
	Contacts(ctx context.Context, q string) ([]Contact, error)
	// OpenContact makes sure the chat with contact id exists and returns its chat ID.
	OpenContact(ctx context.Context, id, name string) (string, error)
}

// MentionResolver tells who the "@<number>" mentions in a chat's message text are (WhatsApp: phone
// numbers or hidden LIDs). Unknown numbers are left out; the UI then shows the raw text.
type MentionResolver interface {
	MentionNames(ctx context.Context, chatID string, nums []string) map[string]Contact
}

// PersonChecker tells whether a chat ID is a person whose profile may be shown without a stored chat
// (people @mentioned in WhatsApp groups).
type PersonChecker interface {
	PersonChat(chatID string) bool
}

// ChatInfoSource fills in network details of a chat.
type ChatInfoSource interface {
	ChatInfo(ctx context.Context, chatID string, d *ChatDetails) error
}

// AvatarSource writes a chat's profile picture; ErrNoAvatar when it has none.
type AvatarSource interface {
	Avatar(ctx context.Context, chatID string, w io.Writer) error
}

var ErrNoAvatar = errors.New("no profile picture")

// Base is what the network clients have in common.
type Base struct {
	ID      string // account ID
	Prefix  string // chat ID prefix, "<id>:"
	Network string
	Store   *store.Store
	Hub     *Hub
}

func NewBase(id, network string, st *store.Store, hub *Hub) Base {
	return Base{ID: id, Prefix: id + ":", Network: network, Store: st, Hub: hub}
}

// String names the account in log lines: "telegram[tg2]".
func (b *Base) String() string { return b.Network + "[" + b.ID + "]" }

// Sent stores a message we have just sent and shows it in the UI.
func (b *Base) Sent(m store.Message) (store.Message, error) {
	m.Sender, m.FromMe, m.Status = "You", true, store.StatusSent
	b.FillReply(&m)
	if _, err := b.Store.AddMessage(m, b.Network, false); err != nil {
		return m, err
	}
	b.Hub.Publish("message", m)
	return m, nil
}

// FillReply fills ReplySender and ReplyText from the stored original message when ReplyToID is set.
func (b *Base) FillReply(m *store.Message) {
	if m.ReplyToID == "" || (m.ReplyText != "" && m.ReplySender != "") {
		return
	}
	orig, err := b.Store.Message(m.ChatID, m.ReplyToID)
	if err != nil {
		return
	}
	if m.ReplySender == "" {
		if orig.FromMe {
			m.ReplySender = "You"
		} else if orig.Sender != "" {
			m.ReplySender = orig.Sender
		} else if c, err := b.Store.Chat(m.ChatID); err == nil {
			m.ReplySender = c.Name
		}
	}
	if m.ReplyText == "" {
		m.ReplyText = ClipReply(orig.Text)
	}
}

// ClipReply turns a message's text into a short single-line quote preview.
func ClipReply(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 200 {
		return string(r[:200]) + "…"
	}
	return s
}

// PublishDeleted tells the open views that messages are gone (text == "") or now show text instead.
func PublishDeleted(h *Hub, chatID string, ids []string, text string) {
	if len(ids) == 0 {
		return
	}
	data := map[string]any{"chatId": chatID, "ids": ids}
	if text != "" {
		data["text"] = text
	}
	h.Publish("deleted", data)
	h.Publish("chats", nil)
}

// DeletedLocally removes messages the network already deleted before a later one in the same
// request failed, so the app doesn't keep showing them (the handler only deletes locally on success).
func DeletedLocally(st *store.Store, h *Hub, chatID string, ids []string) {
	if len(ids) == 0 {
		return
	}
	done, err := st.DeleteMessages(chatID, ids)
	if err != nil {
		log.Printf("store delete in %s: %v", chatID, err)
	}
	PublishDeleted(h, chatID, done, "")
}
