// Package vmic plays a live audio stream (16-bit mono PCM, e.g. from a browser's microphone)
// into a loopback audio device, so that other apps on this computer can pick it as a microphone.
//
// The loopback device itself comes from the OS: macOS "BlackHole 2ch" (brew install --cask blackhole-2ch),
// Windows "CABLE Input" (VB-Audio Virtual Cable), Linux a PulseAudio/PipeWire null sink that Setup creates
// on its own. Playback uses miniaudio (malgo), so the same code runs on all three.
package vmic

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gen2brain/malgo"
)

// Known loopback devices: the playback side of each (what we write to) and the name apps show as the mic.
var known = []struct{ out, mic string }{
	{"BlackHole", "BlackHole 2ch"},          // macOS
	{"CABLE Input", "CABLE Output"},         // Windows, VB-Audio Virtual Cable
	{linuxSinkDesc, linuxSinkDesc + "-Mic"}, // Linux, created by Setup
}

// ErrNoDevice: no loopback device is installed; Hint says how to get one on this OS.
var ErrNoDevice = errors.New("vmic: no virtual microphone device found")

// Hint is how to install the loopback device on this OS.
func Hint() string { return hint }

// Stream is one open playback into the loopback device. Write PCM to it; Close stops it.
type Stream struct {
	Device string // the playback device used
	Mic    string // the name apps show for the microphone side
	Rate   int    // sample rate of the PCM written

	lastFill atomic.Int64 // unix ms of miniaudio's last callback: the device is really playing
	stopped  atomic.Bool  // the device stopped on its own (e.g. coreaudiod restarted)

	ctx *malgo.AllocatedContext
	dev *malgo.Device

	mu  sync.Mutex
	buf []byte // jitter buffer, bytes waiting to be played
	max int    // buffer cap in bytes: older audio is dropped so the delay stays short
	pre int    // bytes to collect before playing starts (and after running dry)
	run bool

	underruns int // times the buffer ran dry mid-talk (a gap in the voice)
	dropped   int // bytes dropped because the buffer was full
}

// Open starts playing into the loopback device. rate is the sample rate of the PCM that will be written
// (mono, signed 16-bit little-endian). The device name can be forced with the VOICE_DEVICE env variable
// (a case-insensitive part of its name).
func Open(rate int) (*Stream, error) {
	if rate < 8000 || rate > 192000 {
		return nil, fmt.Errorf("vmic: bad sample rate %d", rate)
	}
	_ = Setup()
	ctx, err := malgo.InitContext(nil, malgo.ContextConfig{}, nil)
	if err != nil {
		return nil, fmt.Errorf("vmic: audio: %w", err)
	}
	devs, err := ctx.Devices(malgo.Playback)
	if err != nil {
		_ = ctx.Uninit()
		ctx.Free()
		return nil, fmt.Errorf("vmic: list devices: %w", err)
	}
	info, mic := pick(devs)
	if info == nil {
		_ = ctx.Uninit()
		ctx.Free()
		return nil, ErrNoDevice
	}
	s := &Stream{Device: info.Name(), Mic: mic, Rate: rate, ctx: ctx,
		// dictation needs every word more than low latency: a phone's network delivers audio in
		// bursts with gaps, so wait for 250 ms before playing and keep up to 4 s queued.
		max: rate * 2 * 4000 / 1000,
		pre: rate * 2 * 250 / 1000,
	}
	cfg := malgo.DefaultDeviceConfig(malgo.Playback)
	cfg.Playback.Format = malgo.FormatS16
	cfg.Playback.Channels = 1
	cfg.Playback.DeviceID = info.ID.Pointer()
	cfg.SampleRate = uint32(rate)
	cfg.PeriodSizeInMilliseconds = 10
	s.dev, err = malgo.InitDevice(ctx.Context, cfg, malgo.DeviceCallbacks{Data: s.fill, Stop: func() { s.stopped.Store(true) }})
	if err == nil {
		err = s.dev.Start()
	}
	if err != nil {
		s.Close()
		return nil, fmt.Errorf("vmic: open %q: %w", info.Name(), err)
	}
	s.lastFill.Store(time.Now().UnixMilli())
	return s, nil
}

func pick(devs []malgo.DeviceInfo) (*malgo.DeviceInfo, string) {
	match := func(want string) *malgo.DeviceInfo {
		for i := range devs {
			if strings.Contains(strings.ToLower(devs[i].Name()), strings.ToLower(want)) {
				return &devs[i]
			}
		}
		return nil
	}
	if want := os.Getenv("VOICE_DEVICE"); want != "" {
		if d := match(want); d != nil {
			return d, d.Name()
		}
		return nil, ""
	}
	for _, k := range known {
		if d := match(k.out); d != nil {
			return d, k.mic
		}
	}
	return nil, ""
}

// Write queues PCM (mono s16le) for playback.
func (s *Stream) Write(p []byte) {
	s.mu.Lock()
	s.buf = append(s.buf, p...)
	if over := len(s.buf) - s.max; over > 0 {
		over += over & 1 // keep whole samples
		s.buf = append(s.buf[:0], s.buf[over:]...)
		s.dropped += over
	}
	s.mu.Unlock()
}

// Alive: the device is still playing (its callback ran lately). After coreaudiod restarts, an open
// device goes silent; it has to be opened again.
func (s *Stream) Alive() bool {
	return !s.stopped.Load() && time.Since(time.UnixMilli(s.lastFill.Load())) < time.Second
}

// Reset drops queued audio (a new talk starts clean).
func (s *Stream) Reset() {
	s.mu.Lock()
	s.buf, s.run = nil, false
	s.underruns, s.dropped = 0, 0
	s.mu.Unlock()
}

// Flush starts playing what is queued even if it is less than the pre-buffer (the talk ended).
func (s *Stream) Flush() {
	s.mu.Lock()
	if len(s.buf) > 0 {
		s.run = true
	}
	s.mu.Unlock()
}

// Drained: everything written has been played.
func (s *Stream) Drained() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.buf) == 0
}

// Stats since Reset: gaps (buffer ran dry while playing) and ms of audio dropped (buffer full).
func (s *Stream) Stats() (gaps, droppedMs int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.underruns, s.dropped * 1000 / (2 * s.Rate)
}

// fill is miniaudio's callback: it copies buffered audio out, silence when there's none.
func (s *Stream) fill(out, _ []byte, _ uint32) {
	s.lastFill.Store(time.Now().UnixMilli())
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.run && len(s.buf) >= s.pre {
		s.run = true
	}
	n := 0
	if s.run {
		n = copy(out, s.buf)
		s.buf = s.buf[n:]
		if len(s.buf) == 0 {
			s.run = false
			s.buf = nil
			if n < len(out) {
				s.underruns++
			}
		}
	}
	clear(out[n:])
}

// Close stops playback and frees the device.
func (s *Stream) Close() {
	if s.dev != nil {
		s.dev.Uninit()
		s.dev = nil
	}
	if s.ctx != nil {
		_ = s.ctx.Uninit()
		s.ctx.Free()
		s.ctx = nil
	}
}
