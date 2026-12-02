package main

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

var errTest = errors.New("test")

func TestOnParentGoneFiresOnStdinEOF(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()

	fired := make(chan struct{})
	onParentGone(r, func() { close(fired) })

	// Parent still alive: the daemon holds the write end. Nothing fires yet.
	select {
	case <-fired:
		t.Fatal("fired while write end was open")
	case <-time.After(50 * time.Millisecond):
	}

	// Parent dies: its write end closes, the reader sees EOF.
	w.Close()
	select {
	case <-fired:
	case <-time.After(5 * time.Second):
		t.Fatal("did not fire on stdin EOF")
	}
}

func TestClassify(t *testing.T) {
	cases := []struct {
		err      error
		wantCode string
		wantFix  string
	}{
		{errHTTPSDisabled, codeHTTPSDisable, fixHTTPSURL},
		{errors.New("Funnel not available; HTTPS must be enabled. See https://tailscale.com/s/https."), codeHTTPSDisable, fixHTTPSURL},
		{errors.New("you must enable HTTPS in the admin panel to proceed"), codeHTTPSDisable, fixHTTPSURL},
		{errors.New(`Funnel not available; "funnel" node attribute not set. See https://tailscale.com/s/no-funnel.`), codeFunnelDenied, fixFunnelACLURL},
		{errors.New("port 443 is not allowed for funnel"), codeFunnelDenied, fixFunnelACLURL},
		{errors.New("dial tcp: connection refused"), codeOther, ""},
	}
	for _, tc := range cases {
		ev := classify(tc.err)
		if ev.Event != "error" || ev.Code != tc.wantCode || ev.FixURL != tc.wantFix {
			t.Errorf("classify(%q) = %+v, want code %s fix %q", tc.err, ev, tc.wantCode, tc.wantFix)
		}
	}
}

func TestReporterEmitsJSONLines(t *testing.T) {
	var buf bytes.Buffer
	rep := newReporter(&buf)
	rep.emit(statusEvent{Event: "needs_login", AuthURL: "https://login.example/a"})
	rep.emit(statusEvent{Event: "ready", URL: "https://x.ts.net", TailnetAddr: "x:7443"})
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("got %d lines, want 2: %q", len(lines), buf.String())
	}
	if !strings.Contains(lines[0], `"authURL":"https://login.example/a"`) {
		t.Errorf("line 0 = %s", lines[0])
	}
}
