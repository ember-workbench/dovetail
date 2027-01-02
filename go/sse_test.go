package dovetail

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const testSSEPath = "/dovetail/sse"

type sseTestClient struct {
	reader *bufio.Reader
	id     string
	cancel context.CancelFunc
}

func startSSETestHost(t *testing.T, options Options) (*Server, *httptest.Server) {
	t.Helper()
	server := newTestServer(t, options)
	mux := http.NewServeMux()
	mux.Handle("/dovetail/", http.StripPrefix("/dovetail", server))
	host := httptest.NewServer(mux)
	t.Cleanup(host.Close)
	return server, host
}

func openTestSSE(t *testing.T, host *httptest.Server, auth string) *sseTestClient {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, host.URL+testSSEPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", auth)
	resp, err := host.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancel()
		if err := resp.Body.Close(); err != nil {
			t.Error(err)
		}
	})
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("GET /sse: got %s (%s)", resp.Status, resp.Header.Get("Content-Type"))
	}
	client := &sseTestClient{reader: bufio.NewReader(resp.Body), cancel: cancel}
	event, data, err := client.next()
	var opened struct{ Connection string }
	if err != nil || event != "open" || json.Unmarshal([]byte(data), &opened) != nil || opened.Connection == "" {
		t.Fatalf("open event: %q, %q, %v", event, data, err)
	}
	client.id = opened.Connection
	return client
}

func (client *sseTestClient) next() (string, string, error) {
	var event, data string
	for {
		line, err := client.reader.ReadString('\n')
		if err != nil {
			return "", "", err
		}
		line = strings.TrimRight(line, "\r\n")
		switch {
		case line == "" && data != "":
			return event, data, nil
		case strings.HasPrefix(line, "event: "):
			event = strings.TrimPrefix(line, "event: ")
		case strings.HasPrefix(line, "data: "):
			data = strings.TrimPrefix(line, "data: ")
		}
	}
}

func (client *sseTestClient) expect(t *testing.T, kind replyKind) roomTestReply {
	t.Helper()
	_, data, err := client.next()
	var reply roomTestReply
	if err != nil || json.Unmarshal([]byte(data), &reply) != nil || reply.Type != kind {
		t.Fatalf("want %s, got %s (%v)", kind, data, err)
	}
	return reply
}

func postTestSSE(t *testing.T, host *httptest.Server, id, auth, frame string, status int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, host.URL+testSSEPath, strings.NewReader(frame))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Dovetail-Connection", id)
	req.Header.Set("Authorization", auth)
	resp, err := host.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			t.Error(err)
		}
	}()
	if resp.StatusCode != status {
		t.Errorf("POST /sse: got %d, want %d", resp.StatusCode, status)
	}
}

func TestSSEFramesAuthAndCleanup(t *testing.T) {
	t.Parallel()
	ended := make(chan SessionInfo, 1)
	_, host := startSSETestHost(t, Options{
		Limits: Limits{MaxMessageBytes: 160},
		OnSessionEnd: func(_ context.Context, session SessionInfo) error {
			ended <- session
			return nil
		},
	})
	const auth = "Bearer sse-test"
	client := openTestSSE(t, host, auth)
	postTestSSE(t, host, client.id, "Bearer another", helloFrame, http.StatusForbidden)
	postTestSSE(t, host, client.id, auth, strings.Repeat("x", 161), http.StatusRequestEntityTooLarge)
	postTestSSE(t, host, client.id, auth, helloFrame, http.StatusAccepted)
	postTestSSE(t, host, client.id, auth, joinFrame("shared", ""), http.StatusAccepted)
	postTestSSE(t, host, client.id, auth, writeFrame("shared", "save", noteDoc), http.StatusAccepted)
	client.expect(t, replyWelcome)
	client.expect(t, replyAck)
	if ack := client.expect(t, replyAck); ack.Ref != "save" {
		t.Errorf("wrong write acknowledgment: %+v", ack)
	}
	client.cancel()
	select {
	case <-ended:
	case <-time.After(2 * time.Second):
		t.Fatal("the server did not release the closed stream")
	}
	postTestSSE(t, host, client.id, auth, helloFrame, http.StatusNotFound)
}

func TestSSEBusRouting(t *testing.T) {
	t.Parallel()
	bus := &MemoryBus{}
	_, left := startSSETestHost(t, Options{Bus: bus})
	_, right := startSSETestHost(t, Options{Bus: bus})
	const auth = "Bearer proof"
	client := openTestSSE(t, left, auth)
	postTestSSE(t, right, client.id, auth, helloFrame, http.StatusAccepted)
	postTestSSE(t, left, client.id, auth, joinFrame("shared", ""), http.StatusAccepted)
	postTestSSE(t, right, client.id, auth, writeFrame("shared", "save", noteDoc), http.StatusAccepted)
	client.expect(t, replyWelcome)
	client.expect(t, replyAck)
	if ack := client.expect(t, replyAck); ack.Ref != "save" {
		t.Errorf("wrong remote write acknowledgment: %+v", ack)
	}
	postTestSSE(t, right, client.id, "Bearer other", `{"type":"ping","id":"wrong"}`, http.StatusAccepted)
	if _, data, err := client.next(); !errors.Is(err, io.EOF) {
		t.Fatalf("wrong remote proof did not close stream: %s, %v", data, err)
	}
}

func TestSSECapacityAndShutdown(t *testing.T) {
	t.Parallel()
	server, host := startSSETestHost(t, Options{Limits: Limits{MaxConnections: 1}})
	client := openTestSSE(t, host, "")
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, host.URL+testSSEPath, nil)
	if err != nil {
		t.Fatal(err)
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
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("over capacity: got %d, want 503", resp.StatusCode)
	}

	if err := server.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if _, data, err := client.next(); !errors.Is(err, io.EOF) {
		t.Fatalf("shutdown left a stream open: %s, %v", data, err)
	}
}

func TestSSEBusProofAndFailure(t *testing.T) {
	t.Parallel()
	seen := make(chan sseFrame, 1)
	busErr := errors.New("test bus unavailable")
	reported := make(chan error, 1)
	bus := &testFanout{verify: func(_ context.Context, message BusMessage) error {
		var frame sseFrame
		if err := json.Unmarshal(message.Payload, &frame); err != nil {
			return err
		}
		seen <- frame
		return busErr
	}}
	_, host := startSSETestHost(t, Options{Bus: bus, OnError: func(err error) { reported <- err }})
	const auth = "Bearer private-header"
	client := openTestSSE(t, host, auth)
	postTestSSE(t, host, client.id, auth, helloFrame, http.StatusServiceUnavailable)
	if frame := <-seen; frame.Connection != client.id || frame.Auth != sseAuth(auth) || frame.Text != helloFrame {
		t.Errorf("wrong bus request: %+v", frame)
	}
	if err := <-reported; !errors.Is(err, busErr) {
		t.Errorf("wrong reported bus error: %v", err)
	}
}
