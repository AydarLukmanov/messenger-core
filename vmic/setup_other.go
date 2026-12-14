//go:build !linux

package vmic

import "runtime"

const linuxSinkDesc = "VirtualMic"

var hint = map[string]string{
	"darwin":  "install BlackHole: brew install --cask blackhole-2ch (or https://existential.audio/blackhole/), then pick \"BlackHole 2ch\" as the microphone",
	"windows": "install VB-Audio Virtual Cable (https://vb-audio.com/Cable/), then pick \"CABLE Output\" as the microphone",
}[runtime.GOOS]

// Setup does nothing here: on macOS and Windows the loopback device is a driver the user installs.
func Setup() error { return nil }
