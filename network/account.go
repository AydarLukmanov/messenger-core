// Account-level capabilities a network plugin may implement: status, sign-in cards and actions for the
// account dialog, QR login, settings, reconnect, mention handles. The core asks for them by type assertion.
package network

import (
	"context"
	"errors"
	"net/http"

	"messenger/store"
)

// Status is what the UI shows about an account: State is a short machine word ("connected",
// "connecting", "qr", "need_login", "error", …; StateLabel says it for people when the word isn't
// one the UI knows), Error why it isn't working, Extra other fields the plugin's cards may read.
type Status struct {
	State      string
	StateLabel string
	Error      string
	Extra      map[string]any
}

// StatusReporter reports an account's status. Without it an account shows as "connected".
type StatusReporter interface {
	AccountStatus() Status
}

// Reconnecter skips the backoff wait or restarts a stuck connection ("Reconnect" in the UI).
type Reconnecter interface {
	Reconnect() error
}

// Disconnecter is called on shutdown (the session stays valid), unlike Close which ends it for good.
type Disconnecter interface {
	Disconnect()
}

// Configurable accounts keep settings in accounts.json ("Mark chats as read" on Telegram). Settings
// returns the current ones (nil: nothing to save), ApplySettings changes some (only the keys given).
type Configurable interface {
	Settings() map[string]any
	ApplySettings(map[string]any) error
}

// OnAdder is told when the user has just added the account (e.g. to show a QR code right away).
type OnAdder interface {
	OnAdded()
}

// QRCoder serves the login QR code as a PNG picture (nil: none right now).
type QRCoder interface {
	LoginQR() ([]byte, error)
}

// Carder describes the card the account dialog shows for the account. force: the user opened the
// account; otherwise return a card only when the account needs the user (Card.Prompt) or nil.
type Carder interface {
	Card(force bool) *Card
}

// Actor runs the account actions its cards' buttons and forms name (POST /api/accounts/{id}/action/{name}).
type Actor interface {
	Action(ctx context.Context, name string, in ActionInput) (ActionResult, error)
}

// ActionInput is one action request.
type ActionInput struct {
	Values map[string]string // the form's fields
	// OAuthRedirect is where an OAuth provider should send the browser back for a sign-in started from
	// this request: "" when the browser runs on this computer (the plugin's loopback default), else the
	// public callback configured for remote browsers.
	OAuthRedirect string
	W             http.ResponseWriter // for plugins that answer the request themselves (Handled)
	R             *http.Request
}

// ActionResult: URL to open in the browser (an OAuth sign-in), Close the card, or Handled when the
// plugin has written the HTTP response itself.
type ActionResult struct {
	URL     string `json:"url,omitempty"`
	Close   bool   `json:"close,omitempty"`
	Handled bool   `json:"-"`
}

// MentionHandler tells how the account's user is @-mentioned in message text ("@alice", "@15551234567").
type MentionHandler interface {
	MentionHandles() []string
}

// FileLengther tells a message's file size from what the network said about it, before downloading.
type FileLengther interface {
	FileLength(m store.Message) int64
}

// Card is a card of the account dialog, built by the plugin and drawn by the core UI
// (web/src/accounts/AccountDialog.tsx). Texts may hold [links](https://…) and **bold**.
type Card struct {
	Title  string `json:"title,omitempty"`  // "" = the account's name
	Prompt bool   `json:"prompt,omitempty"` // needs the user: shown by itself, not only when the account is opened
	Wide   bool   `json:"wide,omitempty"`
	Sticky bool   `json:"sticky,omitempty"` // a form is being filled in: a click beside the card doesn't close it
	Parts  []Part `json:"parts"`
}

// Part is one piece of a card.
//
//	text, error, hint, warn: a paragraph (warn: a highlighted note)
//	steps:   a numbered list (Items)
//	qr:      the account's login QR code (QRCoder); renews with every status update
//	form:    Fields and a Submit button that run Action; Then "close" closes the card after it
//	button:  runs Action (Confirm asks first); with URL set it opens the URL instead
//	toggle:  a checkbox bound to the account setting Setting (Configurable), Text its label, Hint below
//	details: a collapsed section titled Text holding Parts
//	localOnly: Text is shown only when the app is opened from another device (e.g. OAuth needs this computer)
type Part struct {
	Kind    string   `json:"kind"`
	Text    string   `json:"text,omitempty"`
	Hint    string   `json:"hint,omitempty"`
	Items   []string `json:"items,omitempty"`
	Action  string   `json:"action,omitempty"`
	URL     string   `json:"url,omitempty"`
	Fields  []Field  `json:"fields,omitempty"`
	Submit  string   `json:"submit,omitempty"` // button label
	Busy    string   `json:"busy,omitempty"`   // label while it runs
	Primary bool     `json:"primary,omitempty"`
	Then    string   `json:"then,omitempty"`
	Confirm *Confirm `json:"confirm,omitempty"`
	Setting string   `json:"setting,omitempty"`
	Value   bool     `json:"value,omitempty"`
	Parts   []Part   `json:"parts,omitempty"`
	Alt     string   `json:"alt,omitempty"` // qr: the picture's alt text
}

// Field is one input of a form.
type Field struct {
	Name         string `json:"name"`
	Type         string `json:"type,omitempty"` // text, password, email, tel
	Label        string `json:"label,omitempty"`
	Placeholder  string `json:"placeholder,omitempty"`
	AutoComplete string `json:"autoComplete,omitempty"`
	InputMode    string `json:"inputMode,omitempty"`
	Required     bool   `json:"required,omitempty"`
	AutoFocus    bool   `json:"autoFocus,omitempty"`
}

// Confirm is the question a button asks before it runs.
type Confirm struct {
	Title  string `json:"title"`
	Body   string `json:"body,omitempty"`
	OK     string `json:"ok,omitempty"`
	Danger bool   `json:"danger,omitempty"`
}

// Text, Error, … build card parts.
func Text(s string) Part  { return Part{Kind: "text", Text: s} }
func Error(s string) Part { return Part{Kind: "error", Text: s} }
func Hint(s string) Part  { return Part{Kind: "hint", Text: s} }
func Button(label, action string) Part {
	return Part{Kind: "button", Text: label, Action: action, Primary: true}
}

// ErrUnknownAction answers an action name the account doesn't have.
var ErrUnknownAction = errors.New("unknown account action")
