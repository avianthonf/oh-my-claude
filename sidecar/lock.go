package main

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

const codeAlreadyRunning = "already_running"

// errAlreadyRunning is returned when another omc-tsnet holds the state dir lock; main exits 3.
var errAlreadyRunning = errors.New("omc-tsnet: another instance is already using this state dir")

// exitAlreadyRunning is the process exit status when another instance holds the state dir.
const exitAlreadyRunning = 3

// lockFailed reports a state-lock failure: already_running gets a status line on stdout, anything else is returned as-is.
func lockFailed(err error) error {
	if errors.Is(err, errAlreadyRunning) {
		newReporter(os.Stdout).emit(statusEvent{Event: "error", Code: codeAlreadyRunning, Message: err.Error()})
	}
	return err
}

// acquireStateLock takes an exclusive, non-blocking flock on <dir>/.lock. The lock lives as long as the
// returned file is open, so the caller keeps it for the whole process lifetime.
func acquireStateLock(dir string) (*os.File, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, errAlreadyRunning
		}
		return nil, err
	}
	return f, nil
}
