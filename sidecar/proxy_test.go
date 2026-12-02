package main

import (
	"bufio"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestApplyOutboundFunnel(t *testing.T) {
	h := http.Header{}
	h.Set("X-Forwarded-For", "6.6.6.6")
	h.Set("X-Real-IP", "6.6.6.6")
	h.Set("Forwarded", "for=6.6.6.6")
	h.Set("x-omc-via", "tailnet")
	h.Set("X-Omc-Tailnet-User", "evil@example.com")
	h.Set("X-Omc-Anything", "x")
	h.Set("Authorization", "Bearer keep-me")

	applyOutbound(h, viaFunnel, Identity{PeerIP: "160.79.104.7", TailnetUser: "ignored"})

	want := map[string]string{
		"X-Forwarded-For": "160.79.104.7",
		"X-Omc-Via":       "funnel",
		"Authorization":   "Bearer keep-me",
	}
	for k, v := range want {
		if got := h.Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	for _, k := range []string{"X-Real-Ip", "Forwarded", "X-Omc-Tailnet-User", "X-Omc-Anything", "X-Omc-Tailnet-Tags"} {
		if _, ok := h[http.CanonicalHeaderKey(k)]; ok {
			t.Errorf("%s should be absent, got %q", k, h.Get(k))
		}
	}
	if n := len(h.Values("X-Forwarded-For")); n != 1 {
		t.Errorf("X-Forwarded-For has %d values, want 1 (must replace, not append)", n)
	}
}

func TestApplyOutboundTailnet(t *testing.T) {
	h := http.Header{}
	h.Set("X-Forwarded-For", "6.6.6.6")
	h.Set("X-Omc-Via", "funnel")
	h.Set("X-Omc-Tailnet-Tags", "tag:spoof")

	applyOutbound(h, viaTailnet, Identity{
		PeerIP:      "100.64.0.9",
		TailnetUser: "af@example.com",
		TailnetTags: []string{"tag:ci", "tag:dev"},
	})

	want := map[string]string{
		"X-Forwarded-For":    "100.64.0.9",
		"X-Omc-Via":          "tailnet",
		"X-Omc-Tailnet-User": "af@example.com",
		"X-Omc-Tailnet-Tags": "tag:ci,tag:dev",
	}
	for k, v := range want {
		if got := h.Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	if n := len(h.Values("X-Omc-Via")); n != 1 {
		t.Errorf("X-Omc-Via has %d values, want 1", n)
	}
}

// startUpstream serves handler on a unix socket, as the daemon does.
func startUpstream(t *testing.T, handler http.Handler) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "omc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "http.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: handler}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return sock
}

func fixedIdentity(id Identity) identifyFunc {
	return func(*http.Request) (Identity, error) { return id, nil }
}

func TestProxyHeadersReachUpstreamBothVias(t *testing.T) {
	seen := make(chan http.Header, 2)
	sock := startUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Clone()
		w.WriteHeader(http.StatusOK)
	}))

	cases := []struct {
		name string
		via  via
		id   Identity
		want map[string]string
	}{
		{"funnel", viaFunnel, Identity{PeerIP: "160.79.104.7"}, map[string]string{
			"X-Omc-Via": "funnel", "X-Forwarded-For": "160.79.104.7",
		}},
		{"tailnet", viaTailnet, Identity{PeerIP: "100.64.0.9", TailnetUser: "af@example.com", TailnetTags: []string{"tag:ci"}}, map[string]string{
			"X-Omc-Via": "tailnet", "X-Forwarded-For": "100.64.0.9",
			"X-Omc-Tailnet-User": "af@example.com", "X-Omc-Tailnet-Tags": "tag:ci",
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ts := httptest.NewServer(newProxy(sock, tc.via, fixedIdentity(tc.id)))
			defer ts.Close()

			req, _ := http.NewRequest(http.MethodGet, ts.URL+"/mcp", nil)
			req.Header.Set("X-Forwarded-For", "6.6.6.6")
			req.Header.Set("X-Real-IP", "6.6.6.6")
			req.Header.Set("Forwarded", "for=6.6.6.6")
			req.Header.Set("X-Omc-Via", "tailnet")
			req.Header.Set("X-Omc-Tailnet-User", "root@evil")
			req.Header.Set("X-Omc-Tailnet-Tags", "tag:admin")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()

			got := <-seen
			for k, v := range tc.want {
				if g := got.Get(k); g != v {
					t.Errorf("upstream %s = %q, want %q", k, g, v)
				}
			}
			for _, k := range []string{"X-Real-Ip", "Forwarded"} {
				if _, ok := got[http.CanonicalHeaderKey(k)]; ok {
					t.Errorf("upstream still has %s=%q", k, got.Get(k))
				}
			}
			if tc.via == viaFunnel {
				if _, ok := got["X-Omc-Tailnet-User"]; ok {
					t.Errorf("funnel request leaked X-Omc-Tailnet-User")
				}
				if _, ok := got["X-Omc-Tailnet-Tags"]; ok {
					t.Errorf("funnel request leaked X-Omc-Tailnet-Tags")
				}
			}
			if n := len(got.Values("X-Forwarded-For")); n != 1 {
				t.Errorf("upstream X-Forwarded-For has %d values, want 1", n)
			}
		})
	}
}

func TestProxyIdentityFailureIsForbidden(t *testing.T) {
	sock := startUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("upstream must not be reached when identity fails")
	}))
	deny := func(*http.Request) (Identity, error) { return Identity{}, errTest }
	ts := httptest.NewServer(newProxy(sock, viaTailnet, deny))
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/mcp")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("status = %d, want 403", resp.StatusCode)
	}
}

// TestProxyStreamsBeforeResponseEnds proves no buffering: the upstream holds the
// second SSE event until the test has read the first one through the proxy.
func TestProxyStreamsBeforeResponseEnds(t *testing.T) {
	release := make(chan struct{})
	sock := startUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: one\n\n"))
		w.(http.Flusher).Flush()
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		_, _ = w.Write([]byte("data: two\n\n"))
	}))
	ts := httptest.NewServer(newProxy(sock, viaFunnel, fixedIdentity(Identity{PeerIP: "1.2.3.4"})))
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/events")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	first := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(resp.Body).ReadString('\n')
		first <- line
	}()

	select {
	case line := <-first:
		if !strings.Contains(line, "data: one") {
			t.Fatalf("first line = %q", line)
		}
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("first SSE chunk did not arrive before the response ended: proxy is buffering")
	}
	close(release)
}

func TestHostOf(t *testing.T) {
	if got := hostOf("[2001:db8::1]:443"); got != "2001:db8::1" {
		t.Errorf("hostOf v6 = %q", got)
	}
	if got := hostOf("100.64.0.9:5555"); got != "100.64.0.9" {
		t.Errorf("hostOf v4 = %q", got)
	}
}
