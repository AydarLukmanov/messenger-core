package vmic

import (
	"os/exec"
	"strings"
	"sync"
)

const linuxSinkDesc = "VirtualMic"

const hint = "needs PulseAudio or PipeWire (pipewire-pulse) with pactl; the device is created automatically"

var setupOnce sync.Once

// Setup creates the loopback device if it isn't there: a null sink "VirtualMic" and a source
// "VirtualMic-Mic" that apps can pick as their microphone. It lasts until the audio server restarts.
func Setup() error {
	var err error
	setupOnce.Do(func() {
		out, e := exec.Command("pactl", "list", "short", "sinks").Output()
		if e != nil {
			err = e
			return
		}
		if strings.Contains(string(out), "vmic_sink") {
			return
		}
		if err = exec.Command("pactl", "load-module", "module-null-sink", "sink_name=vmic_sink",
			"sink_properties=device.description="+linuxSinkDesc).Run(); err != nil {
			return
		}
		err = exec.Command("pactl", "load-module", "module-remap-source", "master=vmic_sink.monitor",
			"source_name=vmic_mic", "source_properties=device.description="+linuxSinkDesc+"-Mic").Run()
	})
	return err
}
