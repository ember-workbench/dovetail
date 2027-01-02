package dovetail

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func socketTestServer(t *testing.T, options Options) (*Server, string) {
	t.Helper()
	server := newTestServer(t, options)
	mux := http.NewServeMux()
	mux.Handle("/dovetail/", http.StripPrefix("/dovetail", server))
	host := httptest.NewServer(mux)
	t.Cleanup(host.Close)
	return server, "ws" + strings.TrimPrefix(host.URL, "http") + "/dovetail/ws"
}

func dialTestSocket(t *testing.T, url string, options *websocket.DialOptions) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	socket, response, err := websocket.Dial(ctx, url, options)
	if response != nil && response.Body != nil {
		defer func() {
			if err := response.Body.Close(); err != nil {
				t.Error(err)
			}
		}()
	}
	if err != nil {
		if response != nil {
			t.Fatalf("upgrade returned %s: %v", response.Status, err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// The peer may already have completed the close handshake.
		_ = socket.CloseNow()
	})
	return socket
}

func sendTestSocket(t *testing.T, socket *websocket.Conn, kind websocket.MessageType, raw string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if err := socket.Write(ctx, kind, []byte(raw)); err != nil {
		t.Fatal(err)
	}
}

func readTestSocket(t *testing.T, socket *websocket.Conn, want replyKind) roomTestReply {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	kind, raw, err := socket.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		t.Fatalf("want a text %s frame, got %v, %v", want, kind, err)
	}
	var reply roomTestReply
	if err := json.Unmarshal(raw, &reply); err != nil || reply.Type != want {
		t.Fatalf("want %s, got %s (%v)", want, raw, err)
	}
	return reply
}

func expectSocketClose(t *testing.T, socket *websocket.Conn, want websocket.StatusCode) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	_, _, err := socket.Read(ctx)
	if got := websocket.CloseStatus(err); got != want {
		t.Fatalf("want close %d, got %d (%v)", want, got, err)
	}
}

func TestWebSocketSync(t *testing.T) {
	t.Parallel()
	_, endpoint := socketTestServer(t, Options{})
	writer := dialTestSocket(t, endpoint, nil)
	reader := dialTestSocket(t, endpoint, nil)
	for _, socket := range []*websocket.Conn{writer, reader} {
		sendTestSocket(t, socket, websocket.MessageText, helloFrame)
		readTestSocket(t, socket, replyWelcome)
		sendTestSocket(t, socket, websocket.MessageText, joinFrame("shared", ""))
		readTestSocket(t, socket, replyAck)
	}
	sendTestSocket(t, writer, websocket.MessageText, writeFrame("shared", "store", noteDoc))
	ack := readTestSocket(t, writer, replyAck)
	feed := readTestSocket(t, reader, replyFeed)
	if ack.Ref != "store" || feed.Cursor != ack.Cursor || len(feed.Ops) != 1 {
		t.Errorf("unexpected write acknowledgment or feed: %+v, %+v", ack, feed)
	}
	sendTestSocket(t, writer, websocket.MessageText, `{"type":"doc-update","room":"shared","doc":"one","update":"YQ=="}`)
	if reply := readTestSocket(t, reader, replyDocUpdate); reply.Update != "YQ==" {
		t.Errorf("wrong document update: %+v", reply)
	}
	sendTestSocket(t, reader, websocket.MessageText, `{"type":"doc-sync","room":"shared","doc":"one","step":1,"stateVector":""}`)
	if reply := readTestSocket(t, reader, replyDocSync); reply.Update != "YQ==" {
		t.Errorf("wrong stored document update: %+v", reply)
	}
}

func TestWebSocketFrameLimits(t *testing.T) {
	t.Parallel()
	_, endpoint := socketTestServer(t, Options{Limits: Limits{MaxMessageBytes: 128}})
	socket := dialTestSocket(t, endpoint, nil)
	sendTestSocket(t, socket, websocket.MessageBinary, helloFrame)
	if reply := readTestSocket(t, socket, replyError); reply.Code != invalidMessage {
		t.Errorf("unexpected binary frame error: %+v", reply)
	}
	sendTestSocket(t, socket, websocket.MessageText, helloFrame)
	readTestSocket(t, socket, replyWelcome)
	sendTestSocket(t, socket, websocket.MessageText, strings.Repeat("x", 129))
	expectSocketClose(t, socket, websocket.StatusMessageTooBig)
}

func TestWebSocketSessionCloses(t *testing.T) {
	t.Parallel()
	t.Run("hello timeout", func(t *testing.T) {
		t.Parallel()
		_, endpoint := socketTestServer(t, Options{Limits: Limits{HelloTimeout: 30 * time.Millisecond}})
		expectSocketClose(t, dialTestSocket(t, endpoint, nil), websocket.StatusPolicyViolation)
	})
	t.Run("unsupported version", func(t *testing.T) {
		t.Parallel()
		_, endpoint := socketTestServer(t, Options{})
		socket := dialTestSocket(t, endpoint, nil)
		sendTestSocket(t, socket, websocket.MessageText, `{"type":"hello","versions":[2]}`)
		if reply := readTestSocket(t, socket, replyError); reply.Code != unsupportedVersion {
			t.Errorf("wrong handshake refusal: %+v", reply)
		}
		expectSocketClose(t, socket, websocket.StatusProtocolError)
	})
	t.Run("shutdown", func(t *testing.T) {
		t.Parallel()
		server, endpoint := socketTestServer(t, Options{})
		socket := dialTestSocket(t, endpoint, nil)
		sendTestSocket(t, socket, websocket.MessageText, helloFrame)
		readTestSocket(t, socket, replyWelcome)
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		closed := make(chan error, 1)
		go func() { closed <- server.Shutdown(ctx) }()
		expectSocketClose(t, socket, websocket.StatusGoingAway)
		if err := <-closed; err != nil {
			t.Fatal(err)
		}
	})
}

func TestWebSocketOrigins(t *testing.T) {
	t.Parallel()
	const origin = "https://client.example.test"
	options := &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {origin}}}

	_, restricted := socketTestServer(t, Options{})
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	socket, response, err := websocket.Dial(ctx, restricted, options)
	if socket != nil {
		// Close a connection if the server unexpectedly accepts the origin.
		_ = socket.CloseNow()
	}
	if response != nil && response.Body != nil {
		defer func() {
			if err := response.Body.Close(); err != nil {
				t.Error(err)
			}
		}()
	}
	if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
		t.Fatalf("want cross-origin refusal, got %v, %v", response, err)
	}

	_, allowed := socketTestServer(t, Options{WebSocketOrigins: []string{origin}})
	socket = dialTestSocket(t, allowed, options)
	sendTestSocket(t, socket, websocket.MessageText, helloFrame)
	readTestSocket(t, socket, replyWelcome)
}

func TestWebSocketClosesWithoutPong(t *testing.T) {
	t.Parallel()
	_, endpoint := socketTestServer(t, Options{Limits: Limits{PingInterval: 80 * time.Millisecond}})
	pinged := make(chan struct{}, 1)
	socket := dialTestSocket(t, endpoint, &websocket.DialOptions{
		OnPingReceived: func(context.Context, []byte) bool {
			select {
			case pinged <- struct{}{}:
			default:
			}
			return false
		},
	})
	sendTestSocket(t, socket, websocket.MessageText, helloFrame)
	readTestSocket(t, socket, replyWelcome)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, _, err := socket.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatalf("the server did not close the connection after a missed pong: %v", err)
	}
	select {
	case <-pinged:
	default:
		t.Error("the server did not send a ping")
	}
}
