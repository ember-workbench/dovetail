package dovetail

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const socketIOTestPath = "/dovetail/socket.io/"

func socketIOTestHost(t *testing.T, options Options) (*Server, *httptest.Server) {
	t.Helper()
	server := newTestServer(t, options)
	mux := http.NewServeMux()
	mux.Handle("/dovetail/", http.StripPrefix("/dovetail", server))
	host := httptest.NewServer(mux)
	t.Cleanup(host.Close)
	return server, host
}

func readEngineWS(t *testing.T, conn *websocket.Conn) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	kind, data, err := conn.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		t.Fatalf("read Engine.IO packet %s: %v", data, err)
	}
	return string(data)
}

func connectEngineWS(t *testing.T, host *httptest.Server) *websocket.Conn {
	t.Helper()
	conn := dialTestSocket(t, "ws"+strings.TrimPrefix(host.URL, "http")+socketIOTestPath+"?EIO=4&transport=websocket", nil)
	if open := readEngineWS(t, conn); !strings.HasPrefix(open, "0{") {
		t.Fatalf("wrong Engine.IO handshake: %s", open)
	}
	sendTestSocket(t, conn, websocket.MessageText, "40")
	return conn
}

func toSocketIOEvent(t *testing.T, frame string) string {
	t.Helper()
	return "42" + string(mustTestJSON(t, []string{"frame", frame}))
}

func readSocketIOFrame(t *testing.T, raw string, kind replyKind) roomTestReply {
	t.Helper()
	var event []string
	found := strings.HasPrefix(raw, "42")
	if !found || json.Unmarshal([]byte(raw[2:]), &event) != nil || len(event) != 2 || event[0] != "frame" {
		t.Fatalf("wrong Socket.IO event: %s", raw)
	}
	var reply roomTestReply
	if err := json.Unmarshal([]byte(event[1]), &reply); err != nil || reply.Type != kind {
		t.Fatalf("want %s, got %s (%v)", kind, event[1], err)
	}
	return reply
}

func TestSocketIOWebSocketSessions(t *testing.T) {
	t.Parallel()
	_, host := socketIOTestHost(t, Options{Limits: Limits{MaxConnections: 1}})
	conn := connectEngineWS(t, host)
	if packet := readEngineWS(t, conn); !strings.HasPrefix(packet, "40{") {
		t.Fatalf("wrong namespace handshake: %s", packet)
	}
	sendTestSocket(t, conn, websocket.MessageText, `42["frame",{"wrong":true}]`)
	if reply := readSocketIOFrame(t, readEngineWS(t, conn), replyError); reply.Code != invalidMessage {
		t.Errorf("wrong error for a non-string frame: %+v", reply)
	}
	sendTestSocket(t, conn, websocket.MessageText, toSocketIOEvent(t, helloFrame))
	readSocketIOFrame(t, readEngineWS(t, conn), replyWelcome)
	second := connectEngineWS(t, host)
	if refusal := readEngineWS(t, second); !strings.HasPrefix(refusal, "44{") || !strings.Contains(refusal, "too many connections") {
		t.Errorf("wrong Socket.IO capacity error: %s", refusal)
	}
}

func ioPoll(t *testing.T, host *httptest.Server, method, sid, data string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	target := host.URL + socketIOTestPath + "?EIO=4&transport=polling"
	if sid != "" {
		target += "&sid=" + url.QueryEscape(sid)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, strings.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "text/plain;charset=UTF-8")
	}
	resp, err := host.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			t.Error(err)
		}
	}()
	raw, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("poll returned %s: %s (%v)", resp.Status, raw, err)
	}
	return string(raw)
}

func TestSocketIOPollingSessions(t *testing.T) {
	t.Parallel()
	_, host := socketIOTestHost(t, Options{})
	first := ioPoll(t, host, http.MethodGet, "", "")
	var open struct {
		ID string `json:"sid"`
	}
	if !strings.HasPrefix(first, "0{") || json.Unmarshal([]byte(first[1:]), &open) != nil || open.ID == "" {
		t.Fatalf("wrong polling handshake: %s", first)
	}
	if got := ioPoll(t, host, http.MethodPost, open.ID, "40"); got != "ok" {
		t.Fatalf("wrong polling POST response: %q", got)
	}
	if got := ioPoll(t, host, http.MethodGet, open.ID, ""); !strings.HasPrefix(got, "40{") {
		t.Fatalf("wrong namespace handshake: %s", got)
	}

	for _, step := range []struct {
		input string
		want  replyKind
	}{
		{helloFrame, replyWelcome},
		{joinFrame("shared", ""), replyAck},
		{writeFrame("shared", "save", noteDoc), replyAck},
	} {
		ioPoll(t, host, http.MethodPost, open.ID, toSocketIOEvent(t, step.input))
		readSocketIOFrame(t, ioPoll(t, host, http.MethodGet, open.ID, ""), step.want)
	}
	ioPoll(t, host, http.MethodPost, open.ID, "1")
}

func TestSocketIOSessionCloseEvent(t *testing.T) {
	t.Parallel()
	_, host := socketIOTestHost(t, Options{Limits: Limits{HelloTimeout: 80 * time.Millisecond}})
	conn := connectEngineWS(t, host)
	if packet := readEngineWS(t, conn); !strings.HasPrefix(packet, "40{") {
		t.Fatalf("wrong namespace handshake: %s", packet)
	}
	packet := readEngineWS(t, conn)
	if !strings.HasPrefix(packet, `42["close",`) || !strings.Contains(packet, `"code":1008`) {
		t.Fatalf("wrong close event: %s", packet)
	}
	if packet := readEngineWS(t, conn); packet != "41" {
		t.Errorf("wrong namespace disconnect: %s", packet)
	}
}
