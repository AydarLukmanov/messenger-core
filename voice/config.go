// Voice transcription config: the chosen speech-to-text provider (asr.go) and the local Gemini API key in data/voice.json.
package voice

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
)

// ProviderGemini is the built-in default provider.
const ProviderGemini = "gemini"

// Config holds the user's local voice transcription settings.
// Stored in ~/.messenger/data/voice.json; the API key is never returned in raw form to the browser.
type Config struct {
	Provider     string `json:"provider,omitempty"`     // a provider ID (asr.go); "" or one not in this build = gemini
	GeminiAPIKey string `json:"geminiApiKey,omitempty"` // optional; falls back to GEMINI_API_KEY env var
}

// ConfigView is the safe, redacted view returned by GET/POST /api/voice/config.
type ConfigView struct {
	Provider       string         `json:"provider"`
	Providers      []ProviderView `json:"providers"`
	HasGeminiKey   bool           `json:"hasGeminiKey"`
	GeminiKeyInEnv bool           `json:"geminiKeyInEnv"`
}

// ProviderView is one choice in Settings → Voice & transcription.
type ProviderView struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Error string `json:"error,omitempty"` // why it can't be used right now
}

type configStore struct {
	mu   sync.RWMutex
	path string
	cfg  Config
}

func newConfigStore(path string) *configStore {
	cs := &configStore{path: path}
	if path != "" {
		if b, err := os.ReadFile(path); err == nil {
			_ = json.Unmarshal(b, &cs.cfg)
		}
	}
	return cs
}

// normalizeProvider keeps a provider of this build, else the default (Gemini).
func normalizeProvider(p string) string {
	p = strings.ToLower(strings.TrimSpace(p))
	if _, ok := providerByID(p); ok {
		return p
	}
	return ProviderGemini
}

func (cs *configStore) Get() Config {
	if cs == nil {
		return Config{Provider: ProviderGemini}
	}
	cs.mu.RLock()
	defer cs.mu.RUnlock()
	c := cs.cfg
	c.Provider = normalizeProvider(c.Provider)
	return c
}

func (cs *configStore) EffectiveGeminiKey() (key string, fromEnv bool) {
	c := cs.Get()
	if k := strings.TrimSpace(c.GeminiAPIKey); k != "" {
		return k, false
	}
	if k := strings.TrimSpace(os.Getenv("GEMINI_API_KEY")); k != "" {
		return k, true
	}
	return "", false
}

func (cs *configStore) View() ConfigView {
	c := cs.Get()
	k, fromEnv := cs.EffectiveGeminiKey()
	var list []ProviderView
	for _, p := range Providers() {
		v := ProviderView{ID: p.ID(), Name: p.Name()}
		if err := p.Ready(); err != nil {
			v.Error = err.Error()
		}
		list = append(list, v)
	}
	return ConfigView{
		Provider:       c.Provider,
		Providers:      list,
		HasGeminiKey:   k != "",
		GeminiKeyInEnv: fromEnv && strings.TrimSpace(c.GeminiAPIKey) == "",
	}
}

func (cs *configStore) Save(c Config) error {
	c.Provider = normalizeProvider(c.Provider)
	c.GeminiAPIKey = strings.TrimSpace(c.GeminiAPIKey)

	if cs.path != "" {
		b, err := json.MarshalIndent(c, "", "  ")
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(cs.path), 0o700); err != nil {
			return err
		}
		tmp := cs.path + ".tmp"
		if err := os.WriteFile(tmp, b, 0o600); err != nil {
			return err
		}
		if err := os.Rename(tmp, cs.path); err != nil {
			_ = os.Remove(tmp)
			return err
		}
	}
	cs.mu.Lock()
	cs.cfg = c
	cs.mu.Unlock()
	return nil
}

func (cs *configStore) ClearKey() error {
	c := cs.Get()
	c.GeminiAPIKey = ""
	if strings.TrimSpace(os.Getenv("GEMINI_API_KEY")) == "" && c.Provider == ProviderGemini {
		for _, p := range Providers() { // Gemini can't work without a key: switch to another provider if there is one
			if p.ID() != ProviderGemini {
				c.Provider = p.ID()
				break
			}
		}
	}
	return cs.Save(c)
}

func (h *Handler) ensureConfig() *configStore {
	h.cfgOnce.Do(func() {
		path := ""
		if h.DataDir != "" {
			path = filepath.Join(h.DataDir, "voice.json")
		}
		h.cfg = newConfigStore(path)
		activeConfig.Store(h.cfg)
	})
	return h.cfg
}

// activeConfig is the config of the running server, read by the built-in Gemini provider.
var activeConfig atomic.Pointer[configStore]

// provider returns the chosen speech-to-text provider, or why it can't be used.
func (h *Handler) provider() (Provider, error) {
	p, ok := providerByID(h.ensureConfig().Get().Provider)
	if !ok {
		return nil, errors.New("no speech-to-text provider in this build")
	}
	if err := p.Ready(); err != nil {
		return nil, err
	}
	return p, nil
}

func (h *Handler) getConfig(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, h.ensureConfig().View())
}

func (h *Handler) postConfig(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Provider     *string `json:"provider"`
		GeminiAPIKey string  `json:"geminiApiKey"`
		ClearKey     bool    `json:"clearKey"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, "invalid JSON body", http.StatusBadRequest)
		return
	}
	cs := h.ensureConfig()
	cur := cs.Get()
	if body.ClearKey {
		if err := cs.ClearKey(); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, cs.View())
		return
	}
	if k := strings.TrimSpace(body.GeminiAPIKey); k != "" {
		cur.GeminiAPIKey = k
	}
	if body.Provider != nil {
		cur.Provider = normalizeProvider(*body.Provider)
	}
	if err := cs.Save(cur); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, cs.View())
}

func (h *Handler) testGeminiConfig(w http.ResponseWriter, r *http.Request) {
	var body struct {
		GeminiAPIKey string `json:"geminiApiKey"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	key := strings.TrimSpace(body.GeminiAPIKey)
	if key == "" {
		key, _ = h.ensureConfig().EffectiveGeminiKey()
	}
	if key == "" {
		http.Error(w, "enter or save a Gemini API key first", http.StatusBadRequest)
		return
	}
	modelName, err := testGeminiModel(r.Context(), key)
	if err != nil {
		http.Error(w, err.Error(), statusUpstream)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, map[string]any{"ok": true, "model": modelName})
}
