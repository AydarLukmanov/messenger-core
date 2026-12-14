// Ogg/Opus voice-note packaging (WebM rewrap, ffmpeg fallback) and waveform level parsing.
package voice

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// Voice notes are sent as Ogg/Opus, the format WhatsApp (PTT) and Telegram (voice) play inline.
// Browsers record WebM/Opus (Chrome, Edge), Ogg/Opus (Firefox) or MP4/AAC (Safari): WebM is
// rewrapped into Ogg here without re-encoding; anything else goes through ffmpeg when installed.

// ToOggOpus returns data as Ogg/Opus and its duration in seconds (0 when unknown).
func ToOggOpus(ctx context.Context, data []byte) ([]byte, float64, error) {
	switch {
	case bytes.HasPrefix(data, []byte("OggS")):
		return data, oggDuration(data), nil
	case bytes.HasPrefix(data, []byte{0x1A, 0x45, 0xDF, 0xA3}):
		if out, secs, err := webmToOgg(data); err == nil {
			return out, secs, nil
		}
	}
	out, err := ffmpegOgg(ctx, data)
	if err != nil {
		return nil, 0, err
	}
	return out, oggDuration(out), nil
}

func ffmpegOgg(ctx context.Context, data []byte) ([]byte, error) {
	bin, err := FFmpegPath()
	if err != nil {
		return nil, errors.New("this recording format needs ffmpeg on the server to become a voice message")
	}
	in, err := os.CreateTemp("", "voice-in-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(in.Name())
	if _, err := in.Write(data); err != nil {
		in.Close()
		return nil, err
	}
	in.Close()
	var out, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, bin, "-hide_banner", "-loglevel", "error", "-i", in.Name(),
		"-vn", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-f", "ogg", "pipe:1")
	cmd.Stdout, cmd.Stderr = &out, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("convert the recording: %v %s", err, strings.TrimSpace(stderr.String()))
	}
	return out.Bytes(), nil
}

// ---------- WebM (Matroska) → Ogg ----------

const ebmlUnknown = -1

// ebmlVint reads an EBML variable-length integer; keepMarker keeps the length bits (element IDs).
func ebmlVint(b []byte, keepMarker bool) (val int64, n int, err error) {
	if len(b) == 0 {
		return 0, 0, errors.New("eof")
	}
	first := b[0]
	n = 1
	for mask := byte(0x80); n <= 8 && first&mask == 0; mask >>= 1 {
		n++
	}
	if n > 8 || len(b) < n {
		return 0, 0, errors.New("bad vint")
	}
	if keepMarker {
		val = int64(first)
	} else {
		val = int64(first & (0xFF >> n))
	}
	allOnes := val == int64(0xFF>>n)
	for i := 1; i < n; i++ {
		val = val<<8 | int64(b[i])
		if b[i] != 0xFF {
			allOnes = false
		}
	}
	if !keepMarker && allOnes {
		return ebmlUnknown, n, nil
	}
	return val, n, nil
}

// webmToOgg rewraps the Opus track of a WebM file into an Ogg/Opus file.
func webmToOgg(data []byte) ([]byte, float64, error) {
	const (
		idSegment, idCluster, idTracks, idTrackEntry = 0x18538067, 0x1F43B675, 0x1654AE6B, 0xAE
		idBlockGroup, idTrackNumber, idCodecID       = 0xA0, 0xD7, 0x86
		idCodecPrivate, idSimpleBlock, idBlock       = 0x63A2, 0xA3, 0xA1
		idAudio, idChannels                          = 0xE1, 0x9F
	)
	masters := map[int64]bool{idSegment: true, idCluster: true, idTracks: true, idTrackEntry: true, idBlockGroup: true, idAudio: true}
	var (
		head      []byte
		channels        = 1
		opusTrack int64 = -1
		curTrack  int64
		curCodec  string
		packets   [][]byte
	)
	for i := 0; i < len(data); {
		id, n, err := ebmlVint(data[i:], true)
		if err != nil {
			break
		}
		size, m, err := ebmlVint(data[i+n:], false)
		if err != nil {
			break
		}
		i += n + m
		if id == idTrackEntry {
			curTrack, curCodec = 0, ""
		}
		if masters[id] {
			continue // descend
		}
		if size == ebmlUnknown || i+int(size) > len(data) {
			if id == idSimpleBlock || id == idBlock {
				size = int64(len(data) - i) // truncated last block of a live recording
			} else {
				break
			}
		}
		body := data[i : i+int(size)]
		i += int(size)
		switch id {
		case idTrackNumber:
			curTrack = beUint(body)
			if curCodec == "A_OPUS" {
				opusTrack = curTrack
			}
		case idCodecID:
			curCodec = string(bytes.TrimRight(body, "\x00"))
			if curCodec == "A_OPUS" && curTrack > 0 {
				opusTrack = curTrack
			}
		case idCodecPrivate:
			if bytes.HasPrefix(body, []byte("OpusHead")) {
				head = append([]byte(nil), body...)
			}
		case idChannels:
			channels = int(beUint(body))
		case idSimpleBlock, idBlock:
			tn, k, err := ebmlVint(body, false)
			if err != nil || len(body) < k+3 {
				continue
			}
			if opusTrack > 0 && tn != opusTrack {
				continue
			}
			if body[k+2]&0x06 != 0 {
				return nil, 0, errors.New("laced WebM blocks are not supported")
			}
			if p := body[k+3:]; len(p) > 0 {
				packets = append(packets, p)
			}
		}
	}
	if len(packets) == 0 {
		return nil, 0, errors.New("no Opus audio in the recording")
	}
	if head == nil {
		if channels < 1 || channels > 2 {
			channels = 1
		}
		head = opusHead(channels)
	}
	out, samples := writeOggOpus(head, packets)
	preskip := 0
	if len(head) >= 12 {
		preskip = int(binary.LittleEndian.Uint16(head[10:12]))
	}
	return out, float64(samples-int64(preskip)) / 48000, nil
}

func beUint(b []byte) int64 {
	var v int64
	for _, c := range b {
		v = v<<8 | int64(c)
	}
	return v
}

func opusHead(channels int) []byte {
	h := []byte("OpusHead")
	h = append(h, 1, byte(channels))
	h = binary.LittleEndian.AppendUint16(h, 312)
	h = binary.LittleEndian.AppendUint32(h, 48000)
	h = append(h, 0, 0, 0) // gain, mapping family
	return h
}

// opusSamples is the number of 48 kHz samples in an Opus packet (RFC 6716, 3.1).
func opusSamples(p []byte) int {
	if len(p) == 0 {
		return 0
	}
	toc := p[0]
	cfg := int(toc >> 3)
	var frame int // in 1/400 s units of 120 samples: computed directly in samples below
	switch {
	case cfg < 12:
		frame = []int{480, 960, 1920, 2880}[cfg%4]
	case cfg < 16:
		frame = []int{480, 960}[cfg%2]
	default:
		frame = []int{120, 240, 480, 960}[cfg%4]
	}
	frames := 1
	switch toc & 3 {
	case 1, 2:
		frames = 2
	case 3:
		if len(p) < 2 {
			return 0
		}
		frames = int(p[1] & 0x3F)
	}
	return frame * frames
}

// writeOggOpus writes an Ogg/Opus stream (RFC 7845): the OpusHead page, an OpusTags page, then
// the audio packets. It returns the file and the final granule position.
func writeOggOpus(head []byte, packets [][]byte) ([]byte, int64) {
	var out bytes.Buffer
	const serial = 0x4D534752
	seq := uint32(0)
	page := func(flags byte, granule int64, pkts [][]byte) {
		var segs []byte
		var body []byte
		for _, p := range pkts {
			l := len(p)
			for l >= 255 {
				segs = append(segs, 255)
				l -= 255
			}
			segs = append(segs, byte(l))
			body = append(body, p...)
		}
		h := make([]byte, 27, 27+len(segs))
		copy(h, "OggS")
		h[5] = flags
		binary.LittleEndian.PutUint64(h[6:], uint64(granule))
		binary.LittleEndian.PutUint32(h[14:], serial)
		binary.LittleEndian.PutUint32(h[18:], seq)
		h[26] = byte(len(segs))
		h = append(h, segs...)
		pg := append(h, body...)
		binary.LittleEndian.PutUint32(pg[22:], oggCRC(pg))
		out.Write(pg)
		seq++
	}
	page(0x02, 0, [][]byte{head})
	vendor := "messenger"
	tags := []byte("OpusTags")
	tags = binary.LittleEndian.AppendUint32(tags, uint32(len(vendor)))
	tags = append(tags, vendor...)
	tags = binary.LittleEndian.AppendUint32(tags, 0)
	page(0, 0, [][]byte{tags})
	var granule int64
	var batch [][]byte
	segs := 0
	for i, p := range packets {
		granule += int64(opusSamples(p))
		batch = append(batch, p)
		segs += len(p)/255 + 1
		last := i == len(packets)-1
		if last || segs+len(packets[i+1])/255+1 > 255 || len(batch) >= 50 {
			flags := byte(0)
			if last {
				flags = 0x04
			}
			page(flags, granule, batch)
			batch, segs = nil, 0
		}
	}
	return out.Bytes(), granule
}

var oggTable = func() (t [256]uint32) {
	for i := range t {
		r := uint32(i) << 24
		for j := 0; j < 8; j++ {
			if r&0x80000000 != 0 {
				r = r<<1 ^ 0x04C11DB7
			} else {
				r <<= 1
			}
		}
		t[i] = r
	}
	return
}()

func oggCRC(b []byte) uint32 {
	var c uint32
	for _, x := range b {
		c = c<<8 ^ oggTable[byte(c>>24)^x]
	}
	return c
}

// oggDuration reads the length of an Ogg/Opus file from its last page's granule position.
func oggDuration(data []byte) float64 {
	i := bytes.LastIndex(data, []byte("OggS"))
	if i < 0 || len(data) < i+14 {
		return 0
	}
	g := int64(binary.LittleEndian.Uint64(data[i+6:]))
	preskip := 0
	if h := bytes.Index(data, []byte("OpusHead")); h >= 0 && len(data) >= h+12 {
		preskip = int(binary.LittleEndian.Uint16(data[h+10:]))
	}
	if g <= int64(preskip) {
		return 0
	}
	return float64(g-int64(preskip)) / 48000
}

// ---------- waveforms ----------

// ParseLevels reads "12,40,100,…" (0–100 each) as sent by the composer's recorder.
func ParseLevels(s string) []int {
	var out []int
	for _, f := range strings.Split(s, ",") {
		if v, err := strconv.Atoi(strings.TrimSpace(f)); err == nil {
			out = append(out, min(max(v, 0), 100))
		}
		if len(out) >= 1000 {
			break
		}
	}
	return out
}
