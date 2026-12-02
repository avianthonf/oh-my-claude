package main

import (
	"errors"
	"testing"
)

func TestStateLockIsExclusive(t *testing.T) {
	dir := t.TempDir()
	first, err := acquireStateLock(dir)
	if err != nil {
		t.Fatalf("first lock: %v", err)
	}
	defer first.Close()

	// flock is per open file description, so a second open in the same process conflicts too.
	if _, err := acquireStateLock(dir); !errors.Is(err, errAlreadyRunning) {
		t.Fatalf("second lock: want errAlreadyRunning, got %v", err)
	}

	first.Close()
	again, err := acquireStateLock(dir)
	if err != nil {
		t.Fatalf("lock after release: %v", err)
	}
	again.Close()
}
