package vmic

/*
#cgo LDFLAGS: -framework CoreAudio -framework CoreFoundation
#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <libproc.h>

// 1: some app records from the default input device, 0: none, -1: unknown.
static int vmicDefaultInputRunning(void) {
	AudioObjectPropertyAddress a = {kAudioHardwarePropertyDefaultInputDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
	AudioDeviceID d = 0; UInt32 sz = sizeof(d);
	if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &sz, &d) != 0 || d == 0) return -1;
	UInt32 r = 0; sz = sizeof(r);
	a.mSelector = kAudioDevicePropertyDeviceIsRunningSomewhere;
	if (AudioObjectGetPropertyData(d, &a, 0, NULL, &sz, &r) != 0) return -1;
	return r != 0;
}

// Names of the apps recording audio now (macOS 14.2+), one per line, ourselves excluded.
static int vmicInputApps(char *out, int n) {
	out[0] = 0;
	if (__builtin_available(macOS 14.2, *)) {
		AudioObjectPropertyAddress a = {kAudioHardwarePropertyProcessObjectList, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
		UInt32 sz = 0;
		if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &a, 0, NULL, &sz) != 0) return -1;
		AudioObjectID ids[512];
		if (sz > sizeof(ids)) sz = sizeof(ids);
		if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &sz, ids) != 0) return -1;
		int cnt = 0;
		for (UInt32 i = 0; i < sz / sizeof(AudioObjectID); i++) {
			UInt32 run = 0, s2 = sizeof(run);
			AudioObjectPropertyAddress p = {kAudioProcessPropertyIsRunningInput, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
			if (AudioObjectGetPropertyData(ids[i], &p, 0, NULL, &s2, &run) != 0 || !run) continue;
			pid_t pid = 0; s2 = sizeof(pid);
			p.mSelector = kAudioProcessPropertyPID;
			AudioObjectGetPropertyData(ids[i], &p, 0, NULL, &s2, &pid);
			if (pid == getpid()) continue;
			char name[256]; snprintf(name, sizeof(name), "pid %d", (int)pid);
			char pn[128];
			if (proc_name(pid, pn, sizeof(pn)) > 0) snprintf(name, sizeof(name), "%s", pn);
			CFStringRef b = NULL; s2 = sizeof(b);
			p.mSelector = kAudioProcessPropertyBundleID;
			if (AudioObjectGetPropertyData(ids[i], &p, 0, NULL, &s2, &b) == 0 && b) {
				char bn[200];
				if (CFStringGetLength(b) > 0 && CFStringGetCString(b, bn, sizeof(bn), kCFStringEncodingUTF8)) snprintf(name, sizeof(name), "%s", bn);
				CFRelease(b);
			}
			if ((int)(strlen(out) + strlen(name) + 2) < n) { if (out[0]) strcat(out, "\n"); strcat(out, name); }
			cnt++;
		}
		return cnt;
	}
	return -1;
}
*/
import "C"

import (
	"os/exec"
	"strings"
	"unsafe"
)

// SwitchAudioSource (brew install switchaudio-osx) reads and sets the default input.
func switchBin() string {
	if bin, err := exec.LookPath("SwitchAudioSource"); err == nil {
		return bin
	}
	return "/opt/homebrew/bin/SwitchAudioSource"
}

func currentInput() (string, bool) {
	out, err := exec.Command(switchBin(), "-c", "-t", "input").Output()
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(string(out)), true
}

func setInput(name string) bool {
	return exec.Command(switchBin(), "-t", "input", "-s", name).Run() == nil
}

// inputBusy: the current default mic is recording for some app (a call): switching it would cut
// that app over to the virtual mic.
func inputBusy() (bool, []string) {
	if C.vmicDefaultInputRunning() != 1 {
		return false, nil
	}
	buf := make([]byte, 4096)
	var apps []string
	if C.vmicInputApps((*C.char)(unsafe.Pointer(&buf[0])), C.int(len(buf))) > 0 {
		apps = strings.Split(C.GoString((*C.char)(unsafe.Pointer(&buf[0]))), "\n")
	}
	return true, apps
}
