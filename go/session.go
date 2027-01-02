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
	replyWelcome replyKind = "welcome"
	replyPong    replyKind = "pong"
	replyError   replyKind = "error"
)

type sessionMessage struct {
	Type       replyKind   `json:"type"`
	Version    int         `json:"version,omitempty"`
	Session    string      `json:"session,omitempty"`
	User       *User       `json:"user,omitempty"`
	ICEServers []ICEServer `json:"iceServers,omitempty"`
	Code       wireCode    `json:"code,omitempty"`
	Message    string      `json:"message,omitempty"`
	Ref        string      `json:"ref,omitempty"`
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
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	current := &session{
		id:        "s-" + rand.Text(),
		server:    server,
		transport: transport,
		machine:   newSessionMachine(),
		frames:    newFrameRate(server.limits.MaxMessagesPerSecond, time.Now()),
	}
	if refusal := server.admit(current, cancel); refusal.code != 0 {
		return current.closeTransport(ctx, refusal)
	}
	defer server.release(current)

	status, err := current.run(ctx)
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
	case ctx.Err() != nil:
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
	case frameHello, frameJoin, frameLeave, frameWrite, frameDocUpdate, frameDocSync, frameAwareness:
		// The handshake runs in receive. Room operations will use this boundary.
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

func (s *session) send(ctx context.Context, message sessionMessage) error {
	raw, err := json.Marshal(message)
	if err != nil {
		return fmt.Errorf("encode session reply: %w", err)
	}
	ctx, cancel := context.WithTimeout(ctx, s.server.limits.WriteTimeout)
	defer cancel()
	return s.transport.Send(ctx, raw)
}

func (s *session) finish(ctx context.Context, status sessionClose) error {
	ctx = context.WithoutCancel(ctx)

	stateErr := s.machine.Event(ctx, string(sessionEnded))
	transportErr := s.closeTransport(ctx, status)
	if end := s.server.options.OnSessionEnd; end != nil {
		ctx, cancel := context.WithTimeout(ctx, s.server.limits.WriteTimeout)
		defer cancel()
		if err := end(ctx, SessionInfo{ID: s.id, User: s.user, Rooms: []string{}}); err != nil {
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
	if report := s.server.options.OnError; report != nil {
		report(err)
	}
}
