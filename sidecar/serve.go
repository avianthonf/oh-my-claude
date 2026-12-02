package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
)

const tailnetPort = ":7443"

// runServe publishes the daemon at https://NAME.<tailnet>.ts.net (Funnel, :443)
// and at NAME:7443 on the tailnet (plain HTTP inside WireGuard).
func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	state := fs.String("state", "", "tsnet state directory")
	hostname := fs.String("hostname", "", "tailnet hostname")
	upstream := fs.String("upstream", "", "daemon http.sock path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *state == "" || *hostname == "" || *upstream == "" {
		return errors.New("serve: --state, --hostname and --upstream are required")
	}
	lock, err := acquireStateLock(*state)
	if err != nil {
		return lockFailed(err)
	}
	defer lock.Close()

	rep := newReporter(os.Stdout)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := &tsnet.Server{Hostname: *hostname, Dir: *state}
	onParentGone(os.Stdin, func() {
		cancel()
		_ = srv.Close()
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

	st, err := srv.Up(ctx)
	if err != nil {
		rep.emit(classify(err))
		return err
	}
	if err := preflightFunnel(st); err != nil {
		rep.emit(classify(err))
		return err
	}

	funnelLn, err := srv.ListenFunnel("tcp", ":443")
	if err != nil {
		rep.emit(classify(err))
		return err
	}
	tailnetLn, err := srv.Listen("tcp", tailnetPort)
	if err != nil {
		rep.emit(classify(err))
		return err
	}

	funnelH := newProxy(*upstream, viaFunnel, funnelIdentity)
	tailnetH := newProxy(*upstream, viaTailnet, tailnetIdentity(lc))

	errc := make(chan error, 2)
	funnelSrv := newHTTPServer(funnelH)
	funnelSrv.ConnContext = funnelConnContext
	go func() { errc <- funnelSrv.Serve(funnelLn) }()
	go func() { errc <- newHTTPServer(tailnetH).Serve(tailnetLn) }()

	rep.emit(statusEvent{
		Event:       "ready",
		URL:         "https://" + strings.TrimSuffix(st.Self.DNSName, "."),
		TailnetAddr: *hostname + tailnetPort,
	})
	err = <-errc
	cancel()
	return err
}

// preflightFunnel fails fast with a classifiable error before ListenFunnel,
// using the LocalClient status: HTTPS certs and the funnel node attribute.
func preflightFunnel(st *ipnstate.Status) error {
	if st == nil || st.Self == nil {
		return errors.New("no self node in tailscale status")
	}
	if len(st.CertDomains) == 0 {
		return errHTTPSDisabled
	}
	return ipn.NodeCanFunnel(st.Self)
}

// pollNeedsLogin emits one needs_login event per distinct auth URL until ctx ends.
func pollNeedsLogin(ctx context.Context, lc *local.Client, rep *reporter) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	var last string
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		st, err := lc.Status(ctx)
		if err != nil || st.BackendState != ipn.NeedsLogin.String() || st.AuthURL == "" || st.AuthURL == last {
			continue
		}
		last = st.AuthURL
		rep.emit(statusEvent{Event: "needs_login", AuthURL: last})
	}
}

// funnelSrcKey carries the Funnel client's source address. RemoteAddr on a
// Funnel connection is the ingress relay, not the client.
type funnelSrcKey struct{}

// funnelConnContext records the client address of each accepted Funnel
// connection. ListenFunnel wraps connections in TLS, so the *ipn.FunnelConn
// sits under NetConn().
func funnelConnContext(ctx context.Context, c net.Conn) context.Context {
	if tc, ok := c.(*tls.Conn); ok {
		c = tc.NetConn()
	}
	fc, ok := c.(*ipn.FunnelConn)
	if !ok || !fc.Src.IsValid() {
		return ctx
	}
	return context.WithValue(ctx, funnelSrcKey{}, fc.Src.Addr().Unmap())
}

// funnelIdentity takes the peer address from the request context. The
// allowlist is enforced by the daemon; this fails closed when the connection
// carried no Funnel source address.
func funnelIdentity(r *http.Request) (Identity, error) {
	src, ok := r.Context().Value(funnelSrcKey{}).(netip.Addr)
	if !ok {
		return Identity{}, errors.New("funnel connection has no source address")
	}
	return Identity{PeerIP: src.String()}, nil
}

// tailnetIdentity resolves the tailnet peer via WhoIs. Failure is an error
// (fail closed), never an anonymous request.
func tailnetIdentity(lc *local.Client) identifyFunc {
	return func(r *http.Request) (Identity, error) {
		wi, err := lc.WhoIs(r.Context(), r.RemoteAddr)
		if err != nil {
			return Identity{}, err
		}
		if wi.Node == nil {
			return Identity{}, fmt.Errorf("whois: no node for %s", r.RemoteAddr)
		}
		id := Identity{PeerIP: hostOf(r.RemoteAddr), TailnetTags: wi.Node.Tags}
		if wi.UserProfile != nil {
			id.TailnetUser = wi.UserProfile.LoginName
		}
		return id, nil
	}
}
