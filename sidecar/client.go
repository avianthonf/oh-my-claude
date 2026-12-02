package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"io"
	"log"
	"net"
	"os"
	"sync"
	"syscall"

	"tailscale.com/tsnet"
)

// runClient joins the tailnet as an ephemeral node and splices each connection
// on the local unix socket to target (NAME:7443).
func runClient(args []string) error {
	fs := flag.NewFlagSet("client", flag.ContinueOnError)
	state := fs.String("state", "", "tsnet state directory (ephemeral ok)")
	target := fs.String("target", "", "tailnet address NAME:7443")
	listen := fs.String("listen", "", "local unix socket path to serve")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *target == "" || *listen == "" {
		return errors.New("client: --target and --listen are required")
	}
	stateDir := *state
	if stateDir == "" {
		dir, err := os.MkdirTemp("", "omc-tsnet-client-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(dir)
		stateDir = dir
	}
	lock, err := acquireStateLock(stateDir)
	if err != nil {
		return lockFailed(err)
	}
	defer lock.Close()

	suffix := make([]byte, 4)
	if _, err := rand.Read(suffix); err != nil {
		return err
	}
	rep := newReporter(os.Stdout)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := &tsnet.Server{
		Hostname:  "omc-client-" + hex.EncodeToString(suffix),
		Dir:       stateDir,
		Ephemeral: true,
	}
	onParentGone(os.Stdin, func() {
		cancel()
		_ = srv.Close()
		_ = os.Remove(*listen)
		os.Exit(0)
	})

	if err := srv.Start(); err != nil {
		rep.emit(classify(err))
		return err
	}
	lc, err := srv.LocalClient()
	if err != nil {
		rep.emit(classify(err))
		return err
	}
	go pollNeedsLogin(ctx, lc, rep)

	if _, err := srv.Up(ctx); err != nil {
		rep.emit(classify(err))
		return err
	}

	ln, err := listenUnixPrivate(*listen)
	if err != nil {
		return err
	}
	defer ln.Close()
	rep.emit(statusEvent{Event: "ready", TailnetAddr: *target})

	for {
		conn, err := ln.Accept()
		if err != nil {
			return err
		}
		go splice(ctx, srv, *target, conn)
	}
}

// listenUnixPrivate creates the socket with mode 0600 from the start; the umask
// is tightened around Listen so no wider-permission window exists.
func listenUnixPrivate(path string) (net.Listener, error) {
	_ = os.Remove(path)
	old := syscall.Umask(0o177)
	ln, err := net.Listen("unix", path)
	syscall.Umask(old)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}

// splice copies bytes both ways until both directions finish. Half-closes are
// propagated so the peer sees EOF in each direction.
func splice(ctx context.Context, srv *tsnet.Server, target string, local net.Conn) {
	defer local.Close()
	remote, err := srv.Dial(ctx, "tcp", target)
	if err != nil {
		log.Printf("dial %s: %v", target, err)
		return
	}
	defer remote.Close()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(remote, local)
		closeWrite(remote)
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(local, remote)
		closeWrite(local)
	}()
	wg.Wait()
}

func closeWrite(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
}
