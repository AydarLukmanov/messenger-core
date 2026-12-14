// Email-style networks (Gmail): threads shown as email cards, replies with attachments, labels and
// stars, new emails. The core's email UI and routes (web/email.go) work for any network that implements Emailer.
package network

import (
	"context"
	"io"

	"messenger/store"
)

// Emailer is a network whose chats are email threads.
type Emailer interface {
	// EmailBody returns an email's body as stored by the provider (HTML when isHTML).
	EmailBody(m store.Message) (body string, isHTML bool, err error)
	// EmailCID writes an image embedded in an email (cid: reference) and returns its MIME type.
	EmailCID(m store.Message, cid string, w io.Writer) (string, error)
	EmailThread(chatID string) (EmailThread, error)
	SendEmail(ctx context.Context, chatID string, o EmailOut) (store.Message, error)
	ThreadLabels(chatID string) (EmailLabels, error)
	SetStar(chatID, msgID string, on bool) error
	// Compose sends a new email and returns its message ID (the sync stores it in a new thread).
	Compose(ctx context.Context, to, cc, subject, body string) (string, error)
}

// MaxEmailAttach is the largest total of attachments the email routes take (Gmail's limit).
const MaxEmailAttach = 25 << 20

// EmailMeta is what the UI shows in an email's card and needs to answer it.
type EmailMeta struct {
	ID          string            `json:"id"`
	TS          int64             `json:"ts"`
	Sender      string            `json:"sender"`
	FromMe      bool              `json:"fromMe"`
	From        []string          `json:"from"`
	To          []string          `json:"to"`
	Cc          []string          `json:"cc,omitempty"`
	Subject     string            `json:"subject"`
	HasBody     bool              `json:"hasBody"` // the provider has the email: its HTML can be shown
	Reply       EmailRcpt         `json:"reply"`
	ReplyAll    EmailRcpt         `json:"replyAll"`
	Attachments []EmailAttachMeta `json:"attachments,omitempty"`
}

type EmailRcpt struct {
	To []string `json:"to"`
	Cc []string `json:"cc,omitempty"`
}

type EmailAttachMeta struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Mime  string `json:"mime,omitempty"`
	Media string `json:"media"`
}

type EmailThread struct {
	Me     string            `json:"me"`
	Emails []EmailMeta       `json:"emails"`
	Names  map[string]string `json:"names"` // address (lower case) → display name seen in the thread
}

type EmailFile struct {
	Name, Mime string
	Data       []byte
}

// EmailOut is an answer written in the composer.
type EmailOut struct {
	Mode      string // "reply", "all" (reply all) or "forward"
	ReplyTo   string // the email answered / forwarded (default: the thread's latest)
	To, Cc    string // as typed; empty To on a reply = the default recipients
	Subject   string // empty = "Re: …" / "Fwd: …"
	Text      string
	Files     []EmailFile
	KeepFiles bool // forward: also send the original's attachments
}

type EmailLabels struct {
	Labels  []string `json:"labels"`  // the thread's labels (user labels, Important, Inbox…)
	Starred []string `json:"starred"` // IDs of starred emails
}
