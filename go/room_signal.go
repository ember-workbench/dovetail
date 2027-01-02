package dovetail

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

type signalMessage struct {
	Type frameKind       `json:"type"`
	Room string          `json:"room"`
	From string          `json:"from"`
	To   string          `json:"to,omitempty"`
	User *User           `json:"user,omitempty"`
	Data json.RawMessage `json:"data"`
}

func (s *session) signal(ctx context.Context, frame clientFrame) error {
	name, target := frame.text("room"), frame.text("to")
	if s.version < signalProtocolVersion {
		return s.sendError(ctx, invalidMessage, frame.id, "A signal needs protocol version 2.")
	}
	if frame.id == "" || target == "" {
		return s.sendError(ctx, invalidMessage, frame.id, "A signal needs an ID and a target.")
	}
	r := s.rooms[name]
	if r == nil {
		return s.sendError(ctx, notJoined, frame.id, "Join the room first.")
	}
	data := frame.body["data"]
	size, err := signalDataSize(data)
	if err != nil {
		return s.sendError(ctx, invalidMessage, frame.id, "Signal data must be JSON.")
	}
	if size > s.server.limits.MaxSignalBytes {
		return s.sendError(ctx, tooLarge, frame.id, "The signal data exceeds the size limit.")
	}
	if !s.signals.take(time.Now()) {
		return s.sendError(ctx, rateLimited, frame.id, "Slow down.")
	}
	if hook := s.server.options.AuthorizeSignal; hook != nil {
		allowed, err := hook(ctx, s.user, name)
		if err != nil {
			return s.roomError(ctx, fmt.Errorf("authorize signal: %w", err), frame.id)
		}
		if !allowed {
			return s.sendError(ctx, forbidden, frame.id, "You cannot send signals in this room.")
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	message := signalMessage{Type: frameSignal, Room: name, From: s.id, User: s.user, Data: data}
	if err := s.server.routeSignal(r, target, message); err != nil {
		return s.roomError(ctx, err, frame.id)
	}
	return nil
}

// Measure the encoded JSON value without whitespace or HTML escaping.
func signalDataSize(data json.RawMessage) (int, error) {
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		return 0, err
	}
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return 0, err
	}
	return buffer.Len() - 1, nil // The encoder adds a final newline.
}

func (server *Server) routeSignal(r *room, target string, message signalMessage) error {
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	if server.stopped.Load() || server.rooms[r.name] != r {
		return nil
	}
	if member := r.sessions[target]; member != nil {
		return r.deliverSignal(member, message)
	}
	if server.bus == nil {
		return nil
	}
	message.To = target
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	server.queueBus(BusSignal, payload)
	return nil
}

func (server *Server) applyBusSignal(payload json.RawMessage) error {
	frame, err := parseClientFrame(payload, server.limits)
	if err != nil {
		return err
	}
	target, from, name := frame.text("to"), frame.text("from"), frame.text("room")
	if frame.kind != frameSignal || target == "" || from == "" {
		return errors.New("the remote signal needs a sender and a target")
	}
	var message signalMessage
	if err := json.Unmarshal(payload, &message); err != nil {
		return err
	}
	message.To = ""

	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	r := server.rooms[name]
	if r == nil || server.stopped.Load() {
		return nil
	}
	return r.deliverSignal(r.sessions[target], message)
}

func (r *room) deliverSignal(member *session, message signalMessage) error {
	if member == nil || member.version < signalProtocolVersion {
		return nil
	}
	raw, err := json.Marshal(message)
	if err != nil {
		return err
	}
	r.deliver(member, raw)
	return nil
}
