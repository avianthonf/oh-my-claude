//go:build linux

package main

import "syscall"

const prSetPdeathsig = 1 // PR_SET_PDEATHSIG

// setParentDeathSignal asks the kernel to SIGTERM us when the parent thread
// exits. Stdin EOF is the portable path; this is a Linux backstop. Note the
// signal tracks the forking thread, not the process.
func setParentDeathSignal() error {
	_, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetPdeathsig, uintptr(syscall.SIGTERM), 0)
	if errno != 0 {
		return errno
	}
	return nil
}
