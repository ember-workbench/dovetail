package dovetail

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

func (s *session) documentFrame(ctx context.Context, frame clientFrame) error {
	name := frame.text("room")
	doc := frame.text("doc")
	if s.rooms[name] == nil {
		return s.sendError(ctx, notJoined, "", "Join the room first.")
	}
	if frame.kind == frameDocSync {
		var step float64
		_ = json.Unmarshal(frame.body["step"], &step)
		if step == 1 {
			return s.syncDocument(ctx, name, doc)
		}
	}
	return s.storeDocumentUpdate(ctx, name, doc, frame.text("update"))
}

func (s *session) storeDocumentUpdate(ctx context.Context, name, doc, encoded string) error {
	allowed, err := s.checkWrite(ctx, name, "")
	if !allowed {
		return err
	}
	store := s.server.options.Documents
	if store == nil {
		return s.sendError(ctx, internalError, "", "The document store is unavailable.")
	}
	update, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return s.sendError(ctx, invalidMessage, "", "The update is not valid.")
	}
	if !s.validUpdate(ctx, UpdateRequest{User: s.user, SessionID: s.id, Room: name, Doc: doc, Update: bytes.Clone(update)}) {
		return s.sendError(ctx, invalidMessage, "", "The update is not valid.")
	}
	r := s.rooms[name]
	message := sessionMessage{Type: replyDocUpdate, Room: name, Doc: doc, Update: &encoded, Origin: s.id}
	raw, err := json.Marshal(message)
	if err != nil {
		return s.roomError(ctx, err, "")
	}
	if len(raw) > s.server.limits.MaxMessageBytes {
		return s.sendError(ctx, tooLarge, "", "The document update exceeds the frame size limit.")
	}
	if err := s.appendDocument(ctx, r, doc, update, raw); err != nil {
		if errors.Is(err, ErrDocumentTooLarge) {
			return s.sendError(ctx, tooLarge, "", ErrDocumentTooLarge.Error())
		}
		return s.roomError(ctx, fmt.Errorf("append document update: %w", err), "")
	}
	return nil
}

func (s *session) validUpdate(ctx context.Context, update UpdateRequest) bool {
	hook := s.server.options.ValidateUpdate
	if hook == nil {
		return true
	}
	valid, err := hook(ctx, update)
	if err != nil {
		s.report(fmt.Errorf("validate update: %w", err))
	}
	return err == nil && valid
}

func (s *session) appendDocument(ctx context.Context, r *room, doc string, update, raw []byte) error {
	r.docMu.Lock()
	defer r.docMu.Unlock()
	if err := s.server.options.Documents.Append(ctx, r.name, doc, update); err != nil {
		return err
	}
	s.server.roomMu.Lock()
	r.relay(raw, s)
	s.server.queueBus(BusDocUpdate, raw)
	s.server.roomMu.Unlock()
	return nil
}

func (s *session) syncDocument(ctx context.Context, name, doc string) error {
	store := s.server.options.Documents
	if store == nil {
		return s.sendError(ctx, internalError, "", "The document store is unavailable.")
	}
	updates, err := store.Load(ctx, name, doc)
	if err != nil {
		return s.roomError(ctx, fmt.Errorf("load document: %w", err), "")
	}
	if len(updates) == 0 {
		updates = [][]byte{nil}
	}
	if hook := s.server.options.MergeUpdates; hook != nil && len(updates) > 1 {
		merged, err := hook(ctx, updates)
		if err != nil {
			s.report(fmt.Errorf("merge document updates: %w", err))
		} else if base64.StdEncoding.EncodedLen(len(merged))+len(name)+len(doc)+96 <= s.server.limits.MaxMessageBytes {
			updates = [][]byte{merged}
		}
	}
	for _, update := range updates {
		encoded := base64.StdEncoding.EncodeToString(update)
		if err := s.send(ctx, sessionMessage{Type: replyDocSync, Room: name, Doc: doc, Step: 2, Update: &encoded}); err != nil {
			return err
		}
	}
	return nil
}

func (s *session) awareness(ctx context.Context, frame clientFrame) error {
	name := frame.text("room")
	r := s.rooms[name]
	if r == nil {
		return s.sendError(ctx, notJoined, "", "Join the room first.")
	}
	if isNull(frame.body["state"]) {
		s.server.roomMu.Lock()
		s.server.clearAwareness(r, s)
		s.server.roomMu.Unlock()
		return nil
	}
	state, err := s.checkedAwareness(ctx, name, frame.body["state"])
	if err != nil {
		return s.roomError(ctx, err, "")
	}
	if state == nil {
		return s.sendError(ctx, forbidden, "", "You cannot send this awareness state.")
	}
	raw, err := json.Marshal(sessionMessage{Type: replyAwareness, Room: name, ClientID: s.id, State: state})
	if err != nil {
		return s.roomError(ctx, err, "")
	}
	if len(raw) > s.server.limits.MaxMessageBytes {
		return s.sendError(ctx, tooLarge, "", "The awareness state exceeds the frame size limit.")
	}
	s.setAwareness(r, raw)
	return nil
}

func (s *session) checkedAwareness(ctx context.Context, name string, raw json.RawMessage) (json.RawMessage, error) {
	var state JSONObject
	if err := json.Unmarshal(raw, &state); err != nil {
		return nil, err
	}
	if hook := s.server.options.AuthorizeAwareness; hook != nil {
		checked, allowed, err := hook(ctx, s.user, name, state)
		if err != nil || !allowed {
			return nil, err
		}
		if checked == nil {
			return nil, errors.New("the awareness hook must return an object")
		}
		state = checked
	} else if s.user != nil {
		var user JSONObject
		if json.Unmarshal(state["user"], &user) == nil && user != nil {
			user["id"] = jsonString(s.user.ID)
			state["user"], _ = json.Marshal(user)
		}
	}
	checked, err := json.Marshal(state)
	if err != nil {
		return nil, err
	}
	check := frameValidator{limits: s.server.limits}
	check.jsonObject(checked, "state")
	if check.err != nil {
		return nil, check.err
	}
	return checked, nil
}

func (s *session) setAwareness(r *room, raw []byte) {
	server := s.server
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	if past := r.awareness[s]; past != nil {
		past.timer.Stop()
	}
	entry := &awarenessEntry{}
	entry.timer = time.AfterFunc(server.limits.AwarenessTimeout, func() {
		server.roomMu.Lock()
		defer server.roomMu.Unlock()
		if r.awareness[s] == entry {
			s.server.clearAwareness(r, s)
		}
	})
	r.awareness[s] = entry
	r.relay(raw, s)
	server.queueBus(BusAwareness, raw)
}

func (server *Server) clearAwareness(r *room, s *session) {
	entry := r.awareness[s]
	if entry == nil {
		return
	}
	entry.timer.Stop()
	delete(r.awareness, s)
	// Each field is a string or JSON null, so this message can always encode.
	raw, _ := json.Marshal(sessionMessage{Type: replyAwareness, Room: r.name, ClientID: s.id, State: json.RawMessage("null")})
	r.relay(raw, s)
	server.queueBus(BusAwareness, raw)
}
