package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"

	"tailscale.com/ipn"
)

// funnelListener mimics ListenFunnel's Accept: each connection is an
// *ipn.FunnelConn carrying src. A zero src yields a FunnelConn with no source.
type funnelListener struct {
	net.Listener
	src netip.AddrPort
}

func (l funnelListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &ipn.FunnelConn{Conn: c, Src: l.src}, nil
}

// bareListener returns plain net.Conns, which are not Funnel connections.
type bareListener struct{ net.Listener }

func startFunnelServer(t *testing.T, upstream string, ln net.Listener) string {
	t.Helper()
	srv := newHTTPServer(newProxy(upstream, viaFunnel, funnelIdentity))
	srv.ConnContext = funnelConnContext
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return "http://" + ln.Addr().String() + "/"
}

func getStatus(t *testing.T, url string) int {
	t.Helper()
	c := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := c.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func TestFunnelSourceReachesUpstream(t *testing.T) {
	seen := make(chan string, 4)
	sock := startUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Get("X-Forwarded-For")
		w.WriteHeader(http.StatusOK)
	}))

	cases := []struct {
		name string
		src  netip.AddrPort
		xff  string
	}{
		{"anthropic range", netip.MustParseAddrPort("160.79.104.10:4444"), "160.79.104.10"},
		{"other address", netip.MustParseAddrPort("1.2.3.4:4444"), "1.2.3.4"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			url := startFunnelServer(t, sock, funnelListener{Listener: ln, src: tc.src})
			if got := getStatus(t, url); got != http.StatusOK {
				t.Fatalf("status = %d, want 200", got)
			}
			select {
			case got := <-seen:
				if got != tc.xff {
					t.Errorf("upstream X-Forwarded-For = %q, want %q", got, tc.xff)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("upstream not reached")
			}
		})
	}
}

func TestFunnelMissingSourceFailsClosed(t *testing.T) {
	sock := startUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("request reached upstream without a Funnel source")
		w.WriteHeader(http.StatusOK)
	}))

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	if got := getStatus(t, startFunnelServer(t, sock, funnelListener{Listener: ln})); got != http.StatusForbidden {
		t.Errorf("zero Src: status = %d, want 403", got)
	}

	ln2, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	if got := getStatus(t, startFunnelServer(t, sock, bareListener{ln2})); got != http.StatusForbidden {
		t.Errorf("non-Funnel conn: status = %d, want 403", got)
	}
}

func TestFunnelIdentityNoSourceInContext(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil).WithContext(context.Background())
	if _, err := funnelIdentity(req); err == nil {
		t.Fatal("expected error without source address")
	}
}
