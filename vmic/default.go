package vmic

import (
	"fmt"
	"os"
	"strings"
	"sync"
)

// The system default input is what Claude Code, Codex and agy record from (none of them lets you pick
// a device), so while someone talks the default input is switched to the virtual mic.
// Rules: switch only while talking; never while a call (or any app) is using the current mic;
// remember the previous one in StateFile so a crash or restart still puts it back (Recover).

// StateFile keeps "previous input\nvirtual mic" while the default is switched. Set it before use.
var StateFile string

// BusyError: another app is recording from the current default mic (a call, most likely).
type BusyError struct {
	Mic  string
	Apps []string
}

func (e *BusyError) Error() string {
	who := "another app"
	if len(e.Apps) > 0 {
		who = strings.Join(e.Apps, ", ")
	}
	return fmt.Sprintf("%q is in use by %s (a call?): not switching the microphone", e.Mic, who)
}

var (
	defMu    sync.Mutex
	defCount int    // talks holding the switch
	defPrev  string // input to put back
	defMic   string
)

// UseAsDefault makes mic the default input until release is called. Nested calls (a new talk that
// starts before the previous one ended) share one switch; the last release puts the previous input back.
func UseAsDefault(mic string) (release func(), err error) {
	defMu.Lock()
	defer defMu.Unlock()
	if defCount == 0 {
		cur, ok := currentInput()
		if !ok { // no way to switch on this OS / no SwitchAudioSource: nothing to do
			return func() {}, nil
		}
		if cur != mic {
			if busy, apps := inputBusy(); busy {
				return nil, &BusyError{Mic: cur, Apps: apps}
			}
			if !setInput(mic) {
				return nil, fmt.Errorf("could not make %q the default microphone", mic)
			}
			defPrev, defMic = cur, mic
			saveState(cur, mic)
		} else {
			defPrev, defMic = "", mic // already the default (set by hand): leave it as it is
		}
	}
	defCount++
	var once sync.Once
	return func() { once.Do(releaseDefault) }, nil
}

func releaseDefault() {
	defMu.Lock()
	defer defMu.Unlock()
	if defCount--; defCount > 0 {
		return
	}
	if defPrev != "" {
		if cur, _ := currentInput(); cur == defMic { // only if nobody changed it meanwhile
			setInput(defPrev)
		}
	}
	defPrev, defMic = "", ""
	clearState()
}

// Recover puts back the input a crashed run left switched (call once at startup).
func Recover() (restored string) {
	if StateFile == "" {
		return ""
	}
	b, err := os.ReadFile(StateFile)
	if err != nil {
		return ""
	}
	defer clearState()
	prev, mic, _ := strings.Cut(strings.TrimSpace(string(b)), "\n")
	if cur, ok := currentInput(); ok && prev != "" && cur == mic && setInput(prev) {
		return prev
	}
	return ""
}

func saveState(prev, mic string) {
	if StateFile != "" {
		_ = os.WriteFile(StateFile, []byte(prev+"\n"+mic+"\n"), 0o600)
	}
}

func clearState() {
	if StateFile != "" {
		_ = os.Remove(StateFile)
	}
}
