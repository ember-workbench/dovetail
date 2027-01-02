package dovetail

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/looplab/fsm"
)

const (
	unsupportedVersion wireCode = "unsupported-version"
	unauthorized       wireCode = "unauthorized"
	rateLimited        wireCode = "rate-limited"
	internalError      wireCode = "internal"
	forbidden          wireCode = "forbidden"
	notJoined          wireCode = "not-joined"
)

const (
	baseProtocolVersion   = 1
	signalProtocolVersion = 2
)

type sessionState string
type sessionEvent string

const (
	sessionAwaitHello sessionState = "await-hello"
	sessionActive     sessionState = "active"
	sessionClosed     sessionState = "closed"

	sessionAccepted sessionEvent = "accepted"
	sessionEnded    sessionEvent = "ended"
)

type replyKind string

const (
	replyWelcome   replyKind = "welcome"
	replyPong      replyKind = "pong"
	replyError     replyKind = "error"
	replyAck       replyKind = "ack"
	replyReject    replyKind = "reject"
	replyFeed      replyKind = "feed"
	replyDocUpdate replyKind = "doc-update"
	replyDocSync   replyKind = "doc-sync"
	replyAwareness replyKind = "awareness"
)

type sessionMessage struct {
	Type       replyKind         `json:"type"`
	Version    int               `json:"version,omitempty"`
	Session    string            `json:"session,omitempty"`
	User       *User             `json:"user,omitempty"`
	ICEServers []ICEServer       `json:"iceServers,omitempty"`
	Code       wireCode          `json:"code,omitempty"`
	Message    string            `json:"message,omitempty"`
	Ref        string            `json:"ref,omitempty"`
	Room       string            `json:"room,omitempty"`
	Cursor     string            `json:"cursor,omitempty"`
	Reset      bool              `json:"reset,omitempty"`
	Ops        []json.RawMessage `json:"ops,omitempty"`
	Document   *Document         `json:"document,omitempty"`
	Status     int               `json:"status,omitempty"`
	Errors     *[]JSONObject     `json:"errors,omitempty"`
	Doc        string            `json:"doc,omitempty"`
	Step       int               `json:"step,omitempty"`
	Update     *string           `json:"update,omitempty"`
	Origin     string            `json:"origin,omitempty"`
	ClientID   string            `json:"clientId,omitempty"`
	State      json.RawMessage   `json:"state,omitempty"`
}

// frameTransport moves one frame at a time. Each method must honor cancellation.
// An adapter bounds its own input buffers before it returns a frame to the parser.
type frameTransport interface {
	Read(context.Context) ([]byte, error)
	Send(context.Context, []byte) error
	Close(ctx context.Context, code int, reason string) error
}

type sessionClose struct {
	code   int
	reason string
}

var (
	closeNormal       = sessionClose{code: 1000, reason: "normal closure"}
	closeStopped      = sessionClose{code: 1001, reason: "connection closed"}
	closeUnsupported  = sessionClose{code: 1002, reason: "unsupported version"}
	closeUnauthorized = sessionClose{code: 1008, reason: "unauthorized"}
	closeNoHello      = sessionClose{code: 1008, reason: "no hello"}
	closeTransport    = sessionClose{code: 1011, reason: "transport error"}
	closeSlow         = sessionClose{code: 1013, reason: "rate limited"}
	closeSlowWriter   = sessionClose{code: 1013, reason: "write timeout"}
	closeBusGap       = sessionClose{code: 1012, reason: "room feed interrupted"}
	closeCapacity     = sessionClose{code: 1013, reason: "too many connections"}
)

type session struct {
	id        string
	server    *Server
	transport frameTransport
	machine   *fsm.FSM
	version   int
	user      *User
	frames    frameRate
	rooms     map[string]*room
	output    sessionOutput
}

// newSessionMachine defines both permitted transitions. Guards and effects run
// in the session loop so all work for one connection stays in frame order.
func newSessionMachine() *fsm.FSM {
	return fsm.NewFSM(
		string(sessionAwaitHello),
		fsm.Events{
			{Name: string(sessionAccepted), Src: []string{string(sessionAwaitHello)}, Dst: string(sessionActive)},
			{
				Name: string(sessionEnded),
				Src:  []string{string(sessionAwaitHello), string(sessionActive)},
				Dst:  string(sessionClosed),
			},
		},
		fsm.Callbacks{},
	)
}

func (server *Server) serveSession(ctx context.Context, transport frameTransport) error {
	return server.serveStartedSession(ctx, transport, nil)
}

func (server *Server) serveStartedSession(ctx context.Context, transport frameTransport, start func(context.Context) error) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	current := &session{
		id:        "s-" + rand.Text(),
		server:    server,
		transport: transport,
		machine:   newSessionMachine(),
		frames:    newFrameRate(server.limits.MaxMessagesPerSecond, time.Now()),
		rooms:     make(map[string]*room),
		output:    sessionOutput{queue: make(chan outgoingFrame, outputSlots), cancel: cancel},
	}
	if refusal := server.admit(current, func() { cancel(nil) }); refusal.code != 0 {
		return current.closeTransport(ctx, refusal)
	}
	defer server.release(current)
	if start != nil {
		if err := start(ctx); err != nil {
			return errors.Join(err, current.finish(ctx, closeTransport))
		}
	}

	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		current.writeOutput(ctx)
	}()
	status, err := current.run(ctx)
	cancel(nil)
	<-writerDone
	return errors.Join(err, current.finish(ctx, status))
}

func (s *session) run(ctx context.Context) (sessionClose, error) {
	wait, cancelWait := context.WithTimeout(ctx, s.server.limits.HelloTimeout)
	defer cancelWait()
	for {
		readCtx := ctx
		if s.machine.Is(string(sessionAwaitHello)) {
			readCtx = wait
		}
		raw, err := s.transport.Read(readCtx)
		if err != nil {
			return closeAfterRead(ctx, readCtx, err)
		}
		if readCtx.Err() != nil {
			return closeAfterRead(ctx, readCtx, readCtx.Err())
		}
		status, err := s.receive(ctx, raw)
		if err != nil {
			if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
				return closeSlowWriter, nil
			}
			return closeAfterRead(ctx, ctx, err)
		}
		if status.code != 0 {
			return status, nil
		}
		if s.machine.Is(string(sessionActive)) {
			cancelWait()
		}
	}
}

func closeAfterRead(ctx, readCtx context.Context, err error) (sessionClose, error) {
	switch {
	case errors.Is(err, errBusGap), errors.Is(context.Cause(ctx), errBusGap):
		return closeBusGap, nil
	case errors.Is(context.Cause(ctx), errOutputFull), errors.Is(context.Cause(ctx), context.DeadlineExceeded) && ctx.Err() != context.DeadlineExceeded:
		return closeSlowWriter, nil
	case ctx.Err() != nil:
		if cause := context.Cause(ctx); !errors.Is(cause, ctx.Err()) {
			return closeTransport, fmt.Errorf("session transport: %w", cause)
		}
		return closeStopped, nil
	case errors.Is(readCtx.Err(), context.DeadlineExceeded):
		return closeNoHello, nil
	case errors.Is(err, io.EOF):
		return closeNormal, nil
	default:
		return closeTransport, fmt.Errorf("session transport: %w", err)
	}
}

func (s *session) receive(ctx context.Context, raw []byte) (sessionClose, error) {
	frame, parseErr := parseClientFrame(raw, s.server.limits)
	if parseErr != nil {
		return sessionClose{}, s.sendError(ctx, parseErr.code, "", parseErr.Error())
	}
	if !s.frames.take(time.Now()) {
		if frame.kind == frameDocUpdate || frame.kind == frameDocSync {
			return closeSlow, nil
		}
		return sessionClose{}, s.sendError(ctx, rateLimited, frame.id, "Slow down.")
	}
	if frame.kind == frameHello {
		return s.hello(ctx, frame)
	}
	if s.machine.Is(string(sessionAwaitHello)) {
		return sessionClose{}, s.sendError(ctx, invalidMessage, frame.id, "Send hello first.")
	}
	return sessionClose{}, s.activeFrame(ctx, frame)
}

func (s *session) activeFrame(ctx context.Context, frame clientFrame) error {
	switch frame.kind {
	case framePing:
		return s.send(ctx, sessionMessage{Type: replyPong, Ref: frame.id})
	case frameSignal:
		if err := s.checkSignal(frame); err != nil {
			return s.sendError(ctx, err.code, frame.id, err.detail)
		}
	case frameJoin:
		return s.join(ctx, frame)
	case frameLeave:
		s.leave(frame.text("room"))
		return s.send(ctx, sessionMessage{Type: replyAck, Ref: frame.id})
	case frameWrite:
		return s.write(ctx, frame)
	case frameDocUpdate, frameDocSync:
		return s.documentFrame(ctx, frame)
	case frameAwareness:
		return s.awareness(ctx, frame)
	case frameHello:
		// The handshake runs in receive.
	}
	return s.sendError(ctx, internalError, frame.id, "The room handler is unavailable.")
}

func (s *session) checkSignal(frame clientFrame) *frameError {
	switch {
	case s.version < signalProtocolVersion:
		return &frameError{code: invalidMessage, detail: "A signal needs protocol version 2."}
	case frame.id == "" || frame.body["to"] == nil:
		return &frameError{code: invalidMessage, detail: "A signal needs an ID and a target."}
	}
	var data bytes.Buffer
	if err := json.Compact(&data, frame.body["data"]); err != nil {
		return &frameError{code: invalidMessage, detail: "Signal data must be JSON."}
	}
	if data.Len() > s.server.limits.MaxSignalBytes {
		return &frameError{code: tooLarge, detail: "The signal data exceeds the size limit."}
	}
	return nil
}

func (s *session) sendError(ctx context.Context, code wireCode, ref, message string) error {
	return s.send(ctx, sessionMessage{Type: replyError, Code: code, Ref: ref, Message: message})
}

func (s *session) finish(ctx context.Context, status sessionClose) error {
	ctx = context.WithoutCancel(ctx)

	stateErr := s.machine.Event(ctx, string(sessionEnded))
	rooms := s.leaveAll()
	transportErr := s.closeTransport(ctx, status)
	if end := s.server.options.OnSessionEnd; end != nil {
		ctx, cancel := context.WithTimeout(ctx, s.server.limits.WriteTimeout)
		defer cancel()
		if err := end(ctx, SessionInfo{ID: s.id, User: s.user, Rooms: rooms}); err != nil {
			s.report(fmt.Errorf("session end hook: %w", err))
		}
	}
	return errors.Join(stateErr, transportErr)
}

func (s *session) closeTransport(ctx context.Context, status sessionClose) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.server.limits.WriteTimeout)
	defer cancel()
	return s.transport.Close(ctx, status.code, status.reason)
}

func (s *session) report(err error) {
	s.server.report(err)
}
