// Tests for voice transcription config persistence (Gemini is the default provider), WAV encoding, and Gemini 3.5 Transcribe client.
package voice

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestConfigStoreRoundTrip(t *testing.T) {
	t.Setenv("GEMINI_API_KEY", "")
	p := filepath.Join(t.TempDir(), "voice.json")
	cs := newConfigStore(p)

	if v := cs.View(); v.Provider != ProviderGemini || v.HasGeminiKey { // Gemini is the default
		t.Fatalf("unexpected default view: %+v", v)
	}
	if err := cs.Save(Config{Provider: ProviderGemini, GeminiAPIKey: "AIza-test-key"}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cs2 := newConfigStore(p)
	if v := cs2.View(); v.Provider != ProviderGemini || !v.HasGeminiKey || v.GeminiKeyInEnv {
		t.Fatalf("unexpected reloaded view: %+v", v)
	}
	if err := cs2.ClearKey(); err != nil {
		t.Fatalf("clear: %v", err)
	}
	if v := cs2.View(); v.Provider != ProviderGemini || v.HasGeminiKey { // no other provider to switch to
		t.Fatalf("unexpected cleared view: %+v", v)
	}
}

func TestConfigStoreEnvFallback(t *testing.T) {
	t.Setenv("GEMINI_API_KEY", "AIza-from-env")
	cs := newConfigStore(filepath.Join(t.TempDir(), "voice.json"))
	v := cs.View()
	if !v.HasGeminiKey || !v.GeminiKeyInEnv {
		t.Fatalf("expected env key fallback, got %+v", v)
	}
	key, fromEnv := cs.EffectiveGeminiKey()
	if key != "AIza-from-env" || !fromEnv {
		t.Fatalf("unexpected key=%q fromEnv=%v", key, fromEnv)
	}
}

func TestPCMToWAVHeader(t *testing.T) {
	pcm := make([]byte, 3200)
	wav := pcmToWAV(pcm, 16000)
	if len(wav) != 44+len(pcm) {
		t.Fatalf("got len %d, want %d", len(wav), 44+len(pcm))
	}
	if !bytes.Equal(wav[0:4], []byte("RIFF")) || !bytes.Equal(wav[8:12], []byte("WAVE")) {
		t.Fatalf("bad RIFF/WAVE header: %q", wav[:12])
	}
}

func TestGeminiTranscribeBytesAndErrors(t *testing.T) {
	var gotKey string
	var gotPath string
	var status int
	var respBody string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotKey = r.Header.Get("x-goog-api-key")
		gotPath = r.URL.Path
		w.WriteHeader(status)
		_, _ = w.Write([]byte(respBody))
	}))
	defer srv.Close()

	prevURL, prevClient := geminiBaseURL, geminiHTTPClient
	geminiBaseURL = srv.URL
	geminiHTTPClient = srv.Client()
	defer func() {
		geminiBaseURL = prevURL
		geminiHTTPClient = prevClient
	}()

	// Happy path
	status = http.StatusOK
	respBody = `{"candidates":[{"content":{"parts":[{"text":"Hello from Gemini"}]}}]}`
	txt, err := geminiTranscribeBytes(context.Background(), "AIza-123", []byte("fake-audio"), "audio/ogg", "en")
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if txt != "Hello from Gemini" {
		t.Fatalf("got %q, want %q", txt, "Hello from Gemini")
	}
	if gotKey != "AIza-123" {
		t.Fatalf("got api key header %q", gotKey)
	}
	if gotPath != "/v1beta/models/gemini-3.5-transcribe:generateContent" {
		t.Fatalf("unexpected path %q", gotPath)
	}

	// Rate limit 429
	status = http.StatusTooManyRequests
	respBody = `{"error":{"message":"Quota exceeded"}}`
	_, err = geminiTranscribeBytes(context.Background(), "AIza-123", []byte("fake-audio"), "audio/ogg", "")
	if err == nil || !strings.Contains(err.Error(), "rate limit") {
		t.Fatalf("expected rate limit error, got %v", err)
	}

	// Model test endpoint
	status = http.StatusOK
	respBody = `{"name":"models/gemini-3.5-transcribe","displayName":"Gemini 3.5 Transcribe"}`
	model, err := testGeminiModel(context.Background(), "AIza-123")
	if err != nil {
		t.Fatalf("testGeminiModel: %v", err)
	}
	if model != "Gemini 3.5 Transcribe" {
		t.Fatalf("got model %q", model)
	}

	// Config HTTP handler round-trip
	h := &Handler{DataDir: t.TempDir()}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)

	req := httptest.NewRequest(http.MethodPost, "/api/voice/config", strings.NewReader(`{"provider":"gemini","geminiApiKey":"AIza-xyz"}`))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/voice/config status %d: %s", rec.Code, rec.Body.String())
	}
	var view ConfigView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode view: %v", err)
	}
	if view.Provider != ProviderGemini || !view.HasGeminiKey {
		t.Fatalf("unexpected view: %+v", view)
	}
}
