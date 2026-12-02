//go:build !linux

package main

// setParentDeathSignal is a no-op off Linux; stdin EOF covers parent death.
func setParentDeathSignal() error { return nil }
