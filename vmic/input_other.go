//go:build !darwin

package vmic

// On Linux Setup already makes the VirtualMic source the default; on Windows pick "CABLE Output" as the
// default recording device once in Sound settings. So there is nothing to switch here.
func currentInput() (string, bool)     { return "", false }
func setInput(string) bool              { return false }
func inputBusy() (bool, []string)       { return false, nil }
