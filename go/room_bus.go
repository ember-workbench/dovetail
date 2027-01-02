package dovetail

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

func (server *Server) applyBus(message BusMessage) error {
	if message.Source == "" {
		return errors.New("the event has no source")
	}
	switch message.Kind {
	case BusFeed:
		return server.applyBusFeed(message.Payload)
	case BusDocUpdate:
		return server.applyBusRelay(message.Payload, frameDocUpdate)
	case BusAwareness:
		return server.applyBusRelay(message.Payload, frameAwareness)
	case BusFrame:
		return server.applySSEFrame(message.Payload)
	case BusSignal:
		// The signal handler consumes this event kind.
		return nil
	default:
		return errors.New("unknown event kind")
	}
}

func (server *Server) applyBusFeed(payload json.RawMessage) error {
	if len(payload) > server.limits.MaxMessageBytes {
		return errors.New("the remote feed exceeds the frame size limit")
	}
	var frame struct {
		Kind replyKind         `json:"type"`
		Room string            `json:"room"`
		Ops  []json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal(payload, &frame); err != nil {
		return err
	}
	if frame.Kind != replyFeed || len(frame.Ops) == 0 || len(frame.Ops) > maxFeedOps {
		return errors.New("the remote feed has an invalid kind or operation count")
	}
	ops := make([]json.RawMessage, 0, len(frame.Ops))
	for _, raw := range frame.Ops {
		op, err := decodeStoreOp(raw)
		if err != nil {
			return err
		}
		encoded, err := server.encodeOp(frame.Room, op)
		if err != nil {
			return err
		}
		ops = append(ops, encoded)
	}
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	if r := server.rooms[frame.Room]; r != nil && !server.stopped.Load() {
		_, err := server.deliverFeed(r, ops, nil, false)
		return err
	}
	return nil
}

func (server *Server) applyBusRelay(payload json.RawMessage, kind frameKind) error {
	frame, err := parseClientFrame(payload, server.limits)
	if err != nil {
		return err
	}
	if frame.kind != kind {
		return errors.New("the remote frame has the wrong type")
	}
	field := "clientId"
	if kind == frameDocUpdate {
		field = "origin"
	}
	id := frame.text(field)
	if id == "" {
		return fmt.Errorf("the remote frame needs %s", field)
	}
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	r := server.rooms[frame.text("room")]
	if r == nil || server.stopped.Load() {
		return nil
	}
	if kind == frameDocUpdate {
		r.relay(payload, nil)
		return nil
	}
	return server.relayRemoteAwareness(r, id, frame.body["state"], payload)
}

func (server *Server) relayRemoteAwareness(r *room, id string, state, payload json.RawMessage) error {
	const emptyState = "null"
	if timer := r.remoteAwareness[id]; timer != nil {
		timer.Stop()
		delete(r.remoteAwareness, id)
	}
	if !isNull(state) {
		nullFrame, err := json.Marshal(sessionMessage{
			Type: replyAwareness, Room: r.name, ClientID: id, State: json.RawMessage(emptyState),
		})
		if err != nil {
			return err
		}
		var timer *time.Timer
		timer = time.AfterFunc(server.limits.AwarenessTimeout, func() {
			server.roomMu.Lock()
			defer server.roomMu.Unlock()
			if r.remoteAwareness[id] == timer {
				delete(r.remoteAwareness, id)
				r.relay(nullFrame, nil)
			}
		})
		r.remoteAwareness[id] = timer
	}
	r.relay(payload, nil)
	return nil
}
