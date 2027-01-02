package dovetail

import (
	"context"
	"encoding/json"
	"io"
	"slices"
	"testing"
	"testing/synctest"
	"time"
)

type sessionTestTransport struct {
	input  []string
	output [][]byte
	code   int
	closed int
	wait   func(context.Context) error
	write  func(context.Context) error
}

func (transport *sessionTestTransport) Read(ctx context.Context) ([]byte, error) {
	if len(transport.input) == 0 {
		if transport.wait != nil {
			return nil, transport.wait(ctx)
		}
		return nil, io.EOF
	}
	frame := transport.input[0]
	transport.input = transport.input[1:]
	return []byte(frame), nil
}

func (transport *sessionTestTransport) Send(ctx context.Context, frame []byte) error {
	if transport.write != nil {
		return transport.write(ctx)
	}
	transport.output = append(transport.output, frame)
	return nil
}

func (transport *sessionTestTransport) Close(_ context.Context, code int, _ string) error {
	transport.code = code
	transport.closed++
	return nil
}

type sessionReply struct {
	Type    replyKind       `json:"type"`
	Version int             `json:"version"`
	Session string          `json:"session"`
	User    *User           `json:"user"`
	ICE     json.RawMessage `json:"iceServers"`
	Code    wireCode        `json:"code"`
	Ref     string          `json:"ref"`
}

func sessionReplies(t *testing.T, transport *sessionTestTransport) []sessionReply {
	t.Helper()
	replies := make([]sessionReply, len(transport.output))
	for index, frame := range transport.output {
		if err := json.Unmarshal(frame, &replies[index]); err != nil {
			t.Fatalf("reply %d: %v", index, err)
		}
	}
	return replies
}

func TestSessionNegotiation(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		signals bool
		version int
	}{
		{name: "signals off", version: 1},
		{name: "signals on", signals: true, version: 2},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			var ended []SessionInfo
			server, err := New(Options{
				Signals: test.signals,
				Authenticate: func(_ context.Context, token string) (*User, error) {
					if token != "test-token" {
						t.Errorf("authenticate received the wrong token")
					}
					return &User{ID: "u1"}, nil
				},
				ICEServers: func(_ context.Context, user *User) ([]ICEServer, error) {
					if !test.signals || user == nil || user.ID != "u1" {
						t.Error("unexpected ICE callback")
					}
					return []ICEServer{{URLs: []string{"stun:example.test"}}}, nil
				},
				OnSessionEnd: func(_ context.Context, info SessionInfo) error {
					ended = append(ended, info)
					return nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			transport := &sessionTestTransport{input: []string{
				`{"type":"hello","versions":[2,3,1],"token":"test-token"}`,
				`{"type":"ping","id":"ping"}`,
			}}
			if err := server.serveSession(t.Context(), transport); err != nil {
				t.Fatal(err)
			}
			replies := sessionReplies(t, transport)
			if len(replies) != 2 {
				t.Fatalf("got %d replies, want 2", len(replies))
			}
			welcome := replies[0]
			if welcome.Type != replyWelcome || welcome.Version != test.version || welcome.Session == "" {
				t.Errorf("wrong welcome: %+v", welcome)
			}
			if welcome.User == nil || welcome.User.ID != "u1" || (len(welcome.ICE) != 0) != test.signals {
				t.Errorf("wrong welcome identity or ICE configuration: %+v", welcome)
			}
			if replies[1].Type != replyPong || replies[1].Ref != "ping" {
				t.Errorf("wrong pong: %+v", replies[1])
			}
			if transport.code != 1000 || transport.closed != 1 || len(ended) != 1 {
				t.Fatalf("close code %d, closes %d, end calls %d", transport.code, transport.closed, len(ended))
			}
			if ended[0].ID != welcome.Session || ended[0].User == nil || ended[0].User.ID != "u1" {
				t.Errorf("wrong session end: %+v", ended[0])
			}
		})
	}
}

func TestSessionRefusals(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name  string
		input []string
		codes []wireCode
		close int
	}{
		{
			name: "parser and sequence",
			input: []string{
				`{"type":`,
				`{"type":"hello","versions":[1],"client":{"name":"` + string(make([]byte, 150)) + `"}}`,
				`{"type":"ping","id":"before"}`,
				`{"type":"hello","versions":[1],"token":"valid"}`,
				`{"type":"hello","versions":[1]}`,
				`{"type":"signal","id":"signal","room":"a","to":"peer","data":{}}`,
			},
			codes: []wireCode{invalidMessage, tooLarge, invalidMessage, invalidMessage, invalidMessage},
			close: 1000,
		},
		{
			name:  "unsupported",
			input: []string{`{"type":"hello","versions":[2]}`, `{"type":"ping","id":"ignored"}`},
			codes: []wireCode{unsupportedVersion},
			close: 1002,
		},
		{
			name:  "blank token",
			input: []string{`{"type":"hello","versions":[1],"token":" "}`},
			codes: []wireCode{unauthorized},
			close: 1008,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			server, err := New(Options{
				Limits: Limits{MaxMessageBytes: 128},
				Authenticate: func(_ context.Context, token string) (*User, error) {
					if token != "valid" {
						t.Error("authentication ran for a refused hello")
					}
					return &User{ID: "u"}, nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			transport := &sessionTestTransport{input: test.input}
			if err := server.serveSession(t.Context(), transport); err != nil {
				t.Fatal(err)
			}
			codes := []wireCode{}
			for _, reply := range sessionReplies(t, transport) {
				if reply.Type == replyError {
					codes = append(codes, reply.Code)
				}
			}
			if !slices.Equal(codes, test.codes) || transport.code != test.close || transport.closed != 1 {
				t.Errorf("codes %v, close %d (%d calls); want %v, %d (1 call)",
					codes, transport.code, transport.closed, test.codes, test.close)
			}
		})
	}
}

func TestSessionTimeouts(t *testing.T) {
	t.Parallel()
	block := func(ctx context.Context) error {
		<-ctx.Done()
		return ctx.Err()
	}
	tests := []struct {
		name      string
		transport sessionTestTransport
		close     int
	}{
		{
			name:      "missing hello",
			transport: sessionTestTransport{wait: block},
			close:     1008,
		},
		{
			name: "stalled write",
			transport: sessionTestTransport{
				input: []string{`{"type":"hello","versions":[1]}`},
				write: block,
			},
			close: 1013,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			synctest.Test(t, func(t *testing.T) {
				server, err := New(Options{Limits: Limits{HelloTimeout: time.Second, WriteTimeout: time.Second}})
				if err != nil {
					t.Fatal(err)
				}
				if err := server.serveSession(t.Context(), &test.transport); err != nil {
					t.Fatal(err)
				}
				if test.transport.code != test.close || test.transport.closed != 1 {
					t.Errorf("close code %d, closes %d; want %d, 1", test.transport.code, test.transport.closed, test.close)
				}
			})
		})
	}
}

func TestSessionShutdownAndConnectionLimit(t *testing.T) {
	t.Parallel()
	server, err := New(Options{Limits: Limits{MaxConnections: 1}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	reading := make(chan struct{})
	transport := &sessionTestTransport{wait: func(ctx context.Context) error {
		close(reading)
		<-ctx.Done()
		return ctx.Err()
	}}
	finished := make(chan error, 1)
	go func() { finished <- server.serveSession(ctx, transport) }()
	select {
	case <-reading:
	case <-ctx.Done():
		t.Fatal("the session did not start")
	}
	refused := &sessionTestTransport{}
	if err := server.serveSession(ctx, refused); err != nil || refused.code != 1013 {
		t.Errorf("new session close = %d, error = %v", refused.code, err)
	}
	if err := server.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-finished:
		if err != nil || transport.closed != 1 {
			t.Errorf("session end: %d closes, error %v", transport.closed, err)
		}
	case <-ctx.Done():
		t.Fatal("the session did not finish")
	}
}
