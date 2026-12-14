// Speech-to-text providers (ASR) behind one interface: live 🗣 dictation, audio clips and chat voice
// messages. Gemini (gemini.go) is built in and the default; others are plugins that call RegisterProvider.
package voice

import (
	"context"
	"errors"
	"sort"
	"sync"
)

// ErrNoSpeech: the audio had no words in it (not shown as an error).
var ErrNoSpeech = errors.New("no speech heard")

// Provider is one speech-to-text service.
type Provider interface {
	ID() string   // "gemini": saved in data/voice.json
	Name() string // "Gemini 3.5 Transcribe"
	// Ready tells why the provider can't be used right now (no key, no login), nil when it can.
	Ready() error
	// Dictate transcribes a live talk: d.Audio delivers mono s16le PCM at d.Rate and is closed when the
	// talk ends; the provider reports text with d.Partial / d.Final and returns when all is said.
	// It returns early (any error) when ctx ends: the browser went away.
	Dictate(ctx context.Context, d *Dictation) error
	// TranscribeClip transcribes a complete recording (webm, mp4, ogg, wav).
	TranscribeClip(ctx context.Context, audio []byte, filename, mime, lang string) (string, error)
	// TranscribeFile transcribes a chat's voice/audio/video file on disk.
	TranscribeFile(ctx context.Context, path, mime, lang string) (string, error)
}

// Dictation is one live talk.
type Dictation struct {
	Rate  int    // samples per second
	Lang  string // "" = detect
	Audio <-chan []byte
	// Ready: the service is listening (audio sent before stays queued); Partial: the utterance id so far;
	// Final: a finished utterance.
	Ready   func()
	Partial func(id, text string)
	Final   func(id, text string)
}

var (
	provMu    sync.RWMutex
	providers = map[string]Provider{}
)

// RegisterProvider adds a speech-to-text provider; call it from init().
func RegisterProvider(p Provider) {
	provMu.Lock()
	defer provMu.Unlock()
	if _, dup := providers[p.ID()]; dup {
		panic("voice.RegisterProvider: " + p.ID() + " registered twice")
	}
	providers[p.ID()] = p
}

// Providers lists the providers, the default (Gemini) first.
func Providers() []Provider {
	provMu.RLock()
	defer provMu.RUnlock()
	list := make([]Provider, 0, len(providers))
	for _, p := range providers {
		list = append(list, p)
	}
	sort.Slice(list, func(i, j int) bool {
		if (list[i].ID() == ProviderGemini) != (list[j].ID() == ProviderGemini) {
			return list[i].ID() == ProviderGemini
		}
		return list[i].ID() < list[j].ID()
	})
	return list
}

func providerByID(id string) (Provider, bool) {
	provMu.RLock()
	defer provMu.RUnlock()
	p, ok := providers[id]
	return p, ok
}
