package main

import (
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
)

const (
	fixHTTPSURL      = "https://login.tailscale.com/admin/dns"
	fixFunnelACLURL  = "https://login.tailscale.com/admin/acls/file"
	codeHTTPSDisable = "https_disabled"
	codeFunnelDenied = "funnel_not_allowed"
	codeOther        = "other"
)

var errHTTPSDisabled = errors.New("HTTPS certificates are not enabled for this tailnet")

// statusEvent is one JSON line on stdout. The daemon parses these.
type statusEvent struct {
	Event       string `json:"event"`
	AuthURL     string `json:"authURL,omitempty"`
	URL         string `json:"url,omitempty"`
	TailnetAddr string `json:"tailnetAddr,omitempty"`
	Code        string `json:"code,omitempty"`
	Message     string `json:"message,omitempty"`
	FixURL      string `json:"fixURL,omitempty"`
}

// reporter serializes status events as JSON lines.
type reporter struct {
	mu sync.Mutex
	w  io.Writer
}

func newReporter(w io.Writer) *reporter { return &reporter{w: w} }

func (r *reporter) emit(ev statusEvent) {
	b, err := json.Marshal(ev)
	if err != nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	_, _ = r.w.Write(append(b, '\n'))
}

// classify maps a tsnet/ipn error to a status error event. tsnet returns plain
// errors with fixed text, so string matching is the only signal available.
func classify(err error) statusEvent {
	msg := err.Error()
	ev := statusEvent{Event: "error", Code: codeOther, Message: msg}
	switch {
	case errors.Is(err, errHTTPSDisabled),
		strings.Contains(msg, "HTTPS must be enabled"),
		strings.Contains(msg, "enable HTTPS"):
		ev.Code = codeHTTPSDisable
		ev.FixURL = fixHTTPSURL
	case strings.Contains(msg, "not allowed for funnel"),
		strings.Contains(msg, "node attribute not set"):
		ev.Code = codeFunnelDenied
		ev.FixURL = fixFunnelACLURL
	}
	return ev
}
