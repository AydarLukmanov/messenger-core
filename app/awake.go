// awake.go: keeps the Mac from idle sleep while the server runs (macOS caffeinate), so chats and agents stay reachable.
package app

import (
	"context"
	"log"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"time"
)

// keepAwake holds a "prevent idle system sleep" assertion for as long as this process lives.
// caffeinate -w exits by itself when the server exits; if it is killed meanwhile, it is started again.
// KEEP_AWAKE=0 in .env turns it off. A closed lid still sleeps the Mac unless `sudo pmset -a disablesleep 1`.
func keepAwake(ctx context.Context) {
	if runtime.GOOS != "darwin" || os.Getenv("KEEP_AWAKE") == "0" {
		return
	}
	bin, err := exec.LookPath("caffeinate")
	if err != nil {
		log.Printf("keep awake: caffeinate not found: %v", err)
		return
	}
	pid := strconv.Itoa(os.Getpid())
	log.Printf("keep awake: on (idle sleep blocked while messenger runs; KEEP_AWAKE=0 turns it off)")
	go func() {
		for ctx.Err() == nil {
			cmd := exec.CommandContext(ctx, bin, "-i", "-w", pid)
			if err := cmd.Run(); err != nil && ctx.Err() == nil {
				log.Printf("keep awake: caffeinate stopped (%v), restarting", err)
			}
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
			}
		}
	}()
}
