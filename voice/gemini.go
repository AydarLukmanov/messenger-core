// Gemini 3.5 Transcribe, the built-in default speech-to-text provider: Google's Gemini API (inlineData or Files API).
package voice

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	geminiModel          = "gemini-3.5-transcribe"
	geminiDefaultBaseURL = "https://generativelanguage.googleapis.com"
	geminiInlineMaxBytes = 15 << 20 // 15 MiB inline base64; larger clips go through the Files API
)

// geminiBaseURL is overridable in tests.
var geminiBaseURL = geminiDefaultBaseURL

// geminiHTTPClient is overridable in tests.
var geminiHTTPClient = &http.Client{Timeout: 3 * time.Minute}

// testGeminiModel verifies that apiKey can access gemini-3.5-transcribe without spending tokens.
func testGeminiModel(ctx context.Context, apiKey string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	url := strings.TrimRight(geminiBaseURL, "/") + "/v1beta/models/" + geminiModel
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("x-goog-api-key", apiKey)
	resp, err := geminiHTTPClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("could not reach Gemini API: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", geminiAPIError(resp.StatusCode, resp.Status, body)
	}
	var out struct {
		Name        string `json:"name"`
		DisplayName string `json:"displayName"`
	}
	_ = json.Unmarshal(body, &out)
	if out.DisplayName != "" {
		return out.DisplayName, nil
	}
	if out.Name != "" {
		return out.Name, nil
	}
	return geminiModel, nil
}

// geminiTranscribeFile transcribes a local media file using Gemini 3.5 Transcribe.
// Standard audio files are sent as-is; video or unknown formats are extracted to mono 16 kHz WAV via ffmpeg.
func geminiTranscribeFile(ctx context.Context, apiKey, path, mimeHint, lang string) (string, error) {
	mime := normalizeAudioMime(mimeHint, path)
	var audio []byte
	var err error
	if mime != "" {
		audio, err = os.ReadFile(path)
		if err != nil {
			return "", fmt.Errorf("could not read audio file: %w", err)
		}
	} else {
		audio, err = extractAudioWAV(ctx, path)
		if err != nil {
			return "", err
		}
		mime = "audio/wav"
	}
	if len(audio) == 0 {
		return "", errors.New("the audio is empty")
	}
	return geminiTranscribeBytes(ctx, apiKey, audio, mime, lang)
}

// geminiTranscribeBytes transcribes raw audio bytes using gemini-3.5-transcribe.
func geminiTranscribeBytes(ctx context.Context, apiKey string, audio []byte, mimeType, lang string) (string, error) {
	if len(audio) == 0 {
		return "", errors.New("the audio is empty")
	}
	if mimeType == "" {
		mimeType = "audio/webm"
	}

	var part map[string]any
	var uploadedName string
	if len(audio) <= geminiInlineMaxBytes {
		part = map[string]any{
			"inlineData": map[string]string{
				"mimeType": mimeType,
				"data":     base64.StdEncoding.EncodeToString(audio),
			},
		}
	} else {
		uri, name, err := geminiUploadFile(ctx, apiKey, audio, mimeType)
		if err != nil {
			return "", err
		}
		uploadedName = name
		defer func() {
			if uploadedName != "" {
				dctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				_ = geminiDeleteFile(dctx, apiKey, uploadedName)
			}
		}()
		part = map[string]any{
			"fileData": map[string]string{
				"fileUri":  uri,
				"mimeType": mimeType,
			},
		}
	}

	parts := []any{part}
	if lang = strings.TrimSpace(lang); lang != "" {
		parts = append(parts, map[string]string{"text": "Language hint: " + lang})
	}
	payload := map[string]any{
		"contents": []map[string]any{
			{"parts": parts},
		},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}

	url := strings.TrimRight(geminiBaseURL, "/") + "/v1beta/models/" + geminiModel + ":generateContent"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("x-goog-api-key", apiKey)
	req.Header.Set("Content-Type", "application/json")

	resp, err := geminiHTTPClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("could not reach Gemini transcribe: %w", err)
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", geminiAPIError(resp.StatusCode, resp.Status, respBody)
	}

	var out struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
	}
	if err := json.Unmarshal(respBody, &out); err != nil {
		return "", fmt.Errorf("Gemini transcribe: bad response: %w", err)
	}
	var texts []string
	for _, c := range out.Candidates {
		for _, p := range c.Content.Parts {
			if t := strings.TrimSpace(p.Text); t != "" {
				texts = append(texts, t)
			}
		}
		if len(texts) > 0 {
			break
		}
	}
	text := strings.TrimSpace(strings.Join(texts, "\n"))
	if text == "" {
		return "", ErrNoSpeech
	}
	return text, nil
}

func geminiUploadFile(ctx context.Context, apiKey string, audio []byte, mimeType string) (uri, name string, err error) {
	url := strings.TrimRight(geminiBaseURL, "/") + "/upload/v1beta/files?uploadType=media"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(audio))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("x-goog-api-key", apiKey)
	req.Header.Set("Content-Type", mimeType)
	resp, err := geminiHTTPClient.Do(req)
	if err != nil {
		return "", "", fmt.Errorf("Gemini file upload failed: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", "", geminiAPIError(resp.StatusCode, resp.Status, body)
	}
	var out struct {
		File struct {
			Name string `json:"name"`
			URI  string `json:"uri"`
		} `json:"file"`
		Name string `json:"name"`
		URI  string `json:"uri"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return "", "", fmt.Errorf("Gemini file upload: bad response: %w", err)
	}
	uri = out.File.URI
	name = out.File.Name
	if uri == "" {
		uri = out.URI
		name = out.Name
	}
	if uri == "" {
		return "", "", errors.New("Gemini file upload did not return a file URI")
	}
	return uri, name, nil
}

func geminiDeleteFile(ctx context.Context, apiKey, name string) error {
	name = strings.TrimPrefix(name, "/")
	url := strings.TrimRight(geminiBaseURL, "/") + "/v1beta/" + name
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("x-goog-api-key", apiKey)
	resp, err := geminiHTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return nil
}

func geminiAPIError(code int, status string, body []byte) error {
	var e struct {
		Error struct {
			Message string `json:"message"`
			Status  string `json:"status"`
		} `json:"error"`
	}
	msg := ""
	if json.Unmarshal(body, &e) == nil && strings.TrimSpace(e.Error.Message) != "" {
		msg = strings.TrimSpace(e.Error.Message)
	} else {
		msg = strings.TrimSpace(string(body))
		if len(msg) > 200 {
			msg = msg[:200]
		}
	}
	switch code {
	case http.StatusUnauthorized, http.StatusForbidden:
		if msg != "" {
			return fmt.Errorf("Gemini API key rejected (%s): %s", status, msg)
		}
		return errors.New("Gemini API key rejected: check your key in Settings → Voice & transcription")
	case http.StatusTooManyRequests:
		if msg != "" {
			return fmt.Errorf("Gemini rate limit reached (free tier quota): %s", msg)
		}
		return errors.New("Gemini rate limit reached (free tier quota): try again shortly or pick another provider in Settings")
	default:
		if msg != "" {
			return fmt.Errorf("Gemini transcribe failed (%s): %s", status, msg)
		}
		return fmt.Errorf("Gemini transcribe failed (%s)", status)
	}
}

func normalizeAudioMime(mimeHint, path string) string {
	m := strings.ToLower(strings.TrimSpace(strings.Split(mimeHint, ";")[0]))
	switch m {
	case "audio/ogg", "audio/opus", "audio/mpeg", "audio/mp3", "audio/mp4", "audio/m4a",
		"audio/wav", "audio/x-wav", "audio/webm", "audio/aac", "audio/flac":
		if m == "audio/opus" {
			return "audio/ogg"
		}
		if m == "audio/x-wav" {
			return "audio/wav"
		}
		return m
	}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".ogg", ".oga", ".opus":
		return "audio/ogg"
	case ".mp3":
		return "audio/mp3"
	case ".m4a":
		return "audio/mp4"
	case ".wav":
		return "audio/wav"
	case ".webm":
		return "audio/webm"
	case ".aac":
		return "audio/aac"
	case ".flac":
		return "audio/flac"
	default:
		return ""
	}
}

// extractAudioWAV decodes video or non-standard audio files into 16 kHz mono WAV via ffmpeg.
func extractAudioWAV(ctx context.Context, path string) ([]byte, error) {
	ff, err := FFmpegPath()
	if err != nil {
		return nil, errors.New("transcription needs ffmpeg on the server")
	}
	var stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, ff, "-nostdin", "-loglevel", "error", "-i", path, "-vn", "-ac", "1", "-ar", fmt.Sprint(transcribeRate), "-f", "s16le", "-")
	cmd.Stderr = &stderr
	pcm, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("could not decode the audio: %v %s", err, strings.TrimSpace(stderr.String()))
	}
	if len(pcm) < transcribeRate/5 {
		return nil, errors.New("the audio is empty")
	}
	return pcmToWAV(pcm, transcribeRate), nil
}

// pcmToWAV wraps mono 16-bit signed little-endian PCM into a standard 44-byte RIFF/WAVE container.
func pcmToWAV(pcm []byte, sampleRate int) []byte {
	const (
		numChannels   = 1
		bitsPerSample = 16
	)
	byteRate := sampleRate * numChannels * bitsPerSample / 8
	blockAlign := numChannels * bitsPerSample / 8
	dataSize := len(pcm)

	buf := make([]byte, 44+dataSize)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], uint32(36+dataSize))
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16)
	binary.LittleEndian.PutUint16(buf[20:22], 1) // PCM
	binary.LittleEndian.PutUint16(buf[22:24], numChannels)
	binary.LittleEndian.PutUint32(buf[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(buf[28:32], uint32(byteRate))
	binary.LittleEndian.PutUint16(buf[32:34], uint16(blockAlign))
	binary.LittleEndian.PutUint16(buf[34:36], bitsPerSample)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], uint32(dataSize))
	copy(buf[44:], pcm)
	return buf
}

func init() { RegisterProvider(geminiProvider{}) }

// geminiProvider is Gemini 3.5 Transcribe as a Provider. Dictation is not streamed: the talk is
// buffered and transcribed when it ends.
type geminiProvider struct{}

func (geminiProvider) ID() string   { return ProviderGemini }
func (geminiProvider) Name() string { return "Gemini 3.5 Transcribe" }

func (geminiProvider) key() (string, error) {
	cs := activeConfig.Load()
	if cs == nil {
		cs = newConfigStore("")
	}
	if k, _ := cs.EffectiveGeminiKey(); k != "" {
		return k, nil
	}
	return "", errors.New("Gemini 3.5 Transcribe needs a Gemini API key (Settings → Voice & transcription)")
}

func (g geminiProvider) Ready() error { _, err := g.key(); return err }

func (g geminiProvider) TranscribeClip(ctx context.Context, audio []byte, _, mime, lang string) (string, error) {
	key, err := g.key()
	if err != nil {
		return "", err
	}
	return geminiTranscribeBytes(ctx, key, audio, mime, lang)
}

func (g geminiProvider) TranscribeFile(ctx context.Context, path, mime, lang string) (string, error) {
	key, err := g.key()
	if err != nil {
		return "", err
	}
	return geminiTranscribeFile(ctx, key, path, mime, lang)
}

func (g geminiProvider) Dictate(ctx context.Context, d *Dictation) error {
	key, err := g.key()
	if err != nil {
		return err
	}
	const maxPCMBytes = 40 << 20 // ~7 min at 48 kHz mono s16le
	d.Ready()
	var pcm bytes.Buffer
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case b, ok := <-d.Audio:
			if ok {
				if pcm.Len()+len(b) <= maxPCMBytes {
					pcm.Write(b)
				}
				continue
			}
		}
		break
	}
	if pcm.Len() < d.Rate/5 {
		return nil
	}
	tctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	text, err := geminiTranscribeBytes(tctx, key, pcmToWAV(pcm.Bytes(), d.Rate), "audio/wav", d.Lang)
	if err != nil {
		return err
	}
	d.Final("0", text)
	return nil
}
