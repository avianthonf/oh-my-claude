package main

import (
	"context"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"
)

// via identifies which listener admitted a request. The daemon trusts only
// the X-Omc-* headers the sidecar sets, so this value must never come from
// the client.
type via string

const (
	viaFunnel  via = "funnel"
	viaTailnet via = "tailnet"
)

// Identity is what the sidecar learned about the peer before proxying.
type Identity struct {
	PeerIP      string
	TailnetUser string
	TailnetTags []string
}

// identifyFunc resolves the Identity for a request. A non-nil error fails
// the request closed (403).
type identifyFunc func(*http.Request) (Identity, error)

type identityKey struct{}

// applyOutbound rewrites the outbound header set in place. Every client-supplied
// forwarding or X-Omc-* header is removed first, then the trusted values are set.
// It has no tsnet dependency so it can be tested directly.
func applyOutbound(h http.Header, v via, id Identity) {
	h.Del("X-Forwarded-For")
	h.Del("X-Real-Ip")
	h.Del("Forwarded")
	for k := range h {
		if strings.HasPrefix(http.CanonicalHeaderKey(k), "X-Omc-") {
			delete(h, k)
		}
	}
	switch v {
	case viaFunnel:
		h.Set("X-Omc-Via", "funnel")
		h.Set("X-Forwarded-For", id.PeerIP)
	case viaTailnet:
		h.Set("X-Omc-Via", "tailnet")
		h.Set("X-Omc-Tailnet-User", id.TailnetUser)
		h.Set("X-Omc-Tailnet-Tags", strings.Join(id.TailnetTags, ","))
		h.Set("X-Forwarded-For", id.PeerIP)
	}
}

// proxy forwards requests to the daemon's unix socket without buffering.
type proxy struct {
	rp       *httputil.ReverseProxy
	identify identifyFunc
}

// newProxy returns a handler that proxies to the unix socket at sock.
func newProxy(sock string, v via, identify identifyFunc) http.Handler {
	target := &url.URL{Scheme: "http", Host: "omc-daemon"}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
		IdleConnTimeout: 120 * time.Second,
	}
	rp := &httputil.ReverseProxy{
		// Rewrite (not Director) so ReverseProxy does not append its own
		// X-Forwarded-For from RemoteAddr; Rewrite also strips inbound
		// Forwarded/X-Forwarded-* before calling us.
		Rewrite: func(pr *httputil.ProxyRequest) {
			id, _ := pr.In.Context().Value(identityKey{}).(Identity)
			pr.SetURL(target)
			applyOutbound(pr.Out.Header, v, id)
		},
		FlushInterval: -1,
		Transport:     tr,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			log.Printf("upstream error: %v", err)
			http.Error(w, "upstream unavailable", http.StatusBadGateway)
		},
	}
	return &proxy{rp: rp, identify: identify}
}

func (p *proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id, err := p.identify(r)
	if err != nil {
		log.Printf("request rejected: identity unavailable: %v", err)
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	r = r.WithContext(context.WithValue(r.Context(), identityKey{}, id))
	p.rp.ServeHTTP(w, r)
}

// newHTTPServer applies the timeout policy: no read/write deadline (streams
// may be long-lived), idle connections kept for 120s.
func newHTTPServer(h http.Handler) *http.Server {
	return &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
}

// hostOf strips the port from a RemoteAddr-style "ip:port".
func hostOf(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return remoteAddr
	}
	return host
}
