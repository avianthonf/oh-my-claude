// Command omc-tsnet exposes the oh-my-claude daemon over a tailnet and Funnel.
//
//	omc-tsnet serve  --state DIR --hostname NAME --upstream SOCK
//	omc-tsnet client --state DIR --target NAME:7443 --listen SOCK
//
// Status is reported as JSON lines on stdout. The process exits when stdin
// reaches EOF, which is how the daemon signals its own death.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: omc-tsnet serve|client [flags]")
		os.Exit(2)
	}
	if err := setParentDeathSignal(); err != nil {
		fmt.Fprintln(os.Stderr, "pdeathsig:", err)
		os.Exit(1)
	}
	var err error
	switch os.Args[1] {
	case "serve":
		err = runServe(os.Args[2:])
	case "client":
		err = runClient(os.Args[2:])
	default:
		err = fmt.Errorf("unknown mode %q", os.Args[1])
	}
	if err != nil {
		if errors.Is(err, errAlreadyRunning) {
			os.Exit(exitAlreadyRunning)
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// onParentGone runs fn once r reaches EOF or errors. The daemon holds the
// write end of stdin; when the daemon dies the pipe closes.
func onParentGone(r io.Reader, fn func()) {
	go func() {
		_, _ = io.Copy(io.Discard, r)
		fn()
	}()
}
