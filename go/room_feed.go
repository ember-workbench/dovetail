package dovetail

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
)

type wireOpKind string

const (
	wireUpsert wireOpKind = "upsert"
	wireDelete wireOpKind = "delete"
)

var errPublicNotification = errors.New("a notification goes only to a per-user room")

type wireStoreOp struct {
	Kind     wireOpKind          `json:"op"`
	Document *Document           `json:"document,omitempty"`
	Ref      *ResourceIdentifier `json:"ref,omitempty"`
}

func decodeStoreOp(raw json.RawMessage) (StoreOp, error) {
	var op wireStoreOp
	if err := json.Unmarshal(raw, &op); err != nil {
		return StoreOp{}, err
	}
	if op.Kind == wireUpsert {
		return StoreOp{Kind: StoreUpsert, Document: op.Document}, nil
	}
	return StoreOp{Kind: StoreDelete, Ref: op.Ref}, nil
}

func (server *Server) encodeOp(room string, op StoreOp) (json.RawMessage, error) {
	if !isUserRoom(room) && isNotificationOp(op) {
		return nil, errPublicNotification
	}
	wire, err := op.wire()
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(wire)
	if err != nil {
		return nil, err
	}
	check := frameValidator{limits: server.limits}
	check.name(jsonString(room), "room")
	check.storeOp(raw, false)
	if check.err != nil {
		return nil, check.err
	}
	// Use the longest cursor when checking the frame size.
	feed, err := json.Marshal(feedMessage(room, cursor(^uint64(0)), []json.RawMessage{raw}))
	if err != nil {
		return nil, err
	}
	if len(feed) > server.limits.MaxMessageBytes {
		return nil, &frameError{code: tooLarge, detail: "exceeds the feed frame size limit"}
	}
	return raw, nil
}

func (op StoreOp) wire() (wireStoreOp, error) {
	switch op.Kind {
	case StoreUpsert:
		return wireStoreOp{Kind: wireUpsert, Document: op.Document}, nil
	case StoreDelete:
		return wireStoreOp{Kind: wireDelete, Ref: op.Ref}, nil
	default:
		return wireStoreOp{}, errors.New("unknown store operation")
	}
}

func isNotificationOp(op StoreOp) bool {
	return hasNotification(op.Document) || (op.Ref != nil && op.Ref.Type == notificationType)
}

func jsonString(value string) json.RawMessage {
	raw, _ := json.Marshal(value)
	return raw
}

func hasNotification(document *Document) bool {
	if document == nil {
		return false
	}
	for _, resource := range document.Included {
		if resourceType(resource) == notificationType {
			return true
		}
	}
	var resources []JSONObject
	if data := bytes.TrimSpace(document.Data); len(data) > 0 && data[0] == '[' {
		_ = json.Unmarshal(data, &resources)
	} else {
		var resource JSONObject
		_ = json.Unmarshal(document.Data, &resource)
		resources = []JSONObject{resource}
	}
	for _, resource := range resources {
		if resourceType(resource) == notificationType {
			return true
		}
	}
	return false
}

func resourceType(resource JSONObject) string {
	var kind string
	_ = json.Unmarshal(resource["type"], &kind)
	return kind
}

// Publish sends a JSON:API document to the members of a room and returns its cursor.
func (server *Server) Publish(room string, document Document) (string, error) {
	return server.publishOp(room, StoreOp{Kind: StoreUpsert, Document: &document})
}

// Remove removes a resource from the clients' stores and returns the feed cursor.
func (server *Server) Remove(room string, ref ResourceIdentifier) (string, error) {
	return server.publishOp(room, StoreOp{Kind: StoreDelete, Ref: &ref})
}

func (server *Server) publishOp(name string, op StoreOp) (string, error) {
	raw, err := server.encodeOp(name, op)
	if err != nil {
		return "", err
	}
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	if server.stopped.Load() {
		return "", errStopped
	}
	return server.relayFeed(server.room(name), raw, nil)
}

func feedMessage(name, at string, ops []json.RawMessage) sessionMessage {
	return sessionMessage{Type: replyFeed, Room: name, Cursor: at, Ops: ops}
}

func (server *Server) relayFeed(r *room, op json.RawMessage, except *session) (string, error) {
	ops := []json.RawMessage{op}
	at := server.appendFeed(r, ops)
	raw, err := json.Marshal(feedMessage(r.name, at, ops))
	if err != nil {
		return "", err
	}
	r.relay(raw, except)
	return at, nil
}

func (s *session) write(ctx context.Context, frame clientFrame) error {
	name := frame.text("room")
	allowed, err := s.checkWrite(ctx, name, frame.id)
	if !allowed {
		return err
	}
	op, err := decodeStoreOp(frame.body["op"])
	if err != nil {
		return s.sendError(ctx, invalidMessage, frame.id, "The store operation is not valid.")
	}
	if isUserRoom(name) {
		return s.reject(ctx, frame.id, http.StatusUnprocessableEntity, "A per-user room takes only notification upserts.")
	}
	if isNotificationOp(op) {
		return s.reject(ctx, frame.id, http.StatusForbidden, errPublicNotification.Error())
	}
	if _, err := s.server.encodeOp(name, op); err != nil {
		return s.feedError(ctx, frame.id, err)
	}
	result, err := s.hostWrite(ctx, frame.id, name, op)
	if err != nil {
		return s.roomError(ctx, fmt.Errorf("host write: %w", err), frame.id)
	}
	if result.Rejection != nil {
		return s.sendRejection(ctx, frame.id, *result.Rejection)
	}
	if result.Document != nil {
		op = StoreOp{Kind: StoreUpsert, Document: result.Document}
	}
	return s.acceptWrite(ctx, name, frame.id, op, result.Document)
}

func (s *session) hostWrite(ctx context.Context, id, room string, op StoreOp) (WriteResult, error) {
	if hook := s.server.options.HandleWrite; hook != nil {
		return hook(ctx, WriteRequest{User: s.user, SessionID: s.id, ID: id, Room: room, Op: op})
	}
	return WriteResult{}, nil
}

func (s *session) acceptWrite(ctx context.Context, name, ref string, op StoreOp, document *Document) error {
	raw, err := s.server.encodeOp(name, op)
	if err != nil {
		return s.feedError(ctx, ref, err)
	}
	server := s.server
	server.roomMu.Lock()
	at, err := server.relayFeed(s.rooms[name], raw, s)
	if err != nil {
		server.roomMu.Unlock()
		return s.roomError(ctx, err, ref)
	}
	reply, err := s.queueReply(sessionMessage{Type: replyAck, Ref: ref, Cursor: at, Document: document})
	server.roomMu.Unlock()
	if err != nil {
		return err
	}
	return reply.wait(ctx)
}

func (s *session) feedError(ctx context.Context, ref string, err error) error {
	var frameErr *frameError
	switch {
	case errors.Is(err, errPublicNotification):
		return s.reject(ctx, ref, http.StatusForbidden, err.Error())
	case errors.As(err, &frameErr):
		return s.sendError(ctx, frameErr.code, ref, frameErr.Error())
	default:
		return s.roomError(ctx, err, ref)
	}
}

func (s *session) reject(ctx context.Context, ref string, status int, detail string) error {
	return s.sendRejection(ctx, ref, Rejection{Status: status, Errors: []JSONObject{
		{"detail": jsonString(detail)},
	}})
}

func (s *session) sendRejection(ctx context.Context, ref string, rejection Rejection) error {
	if rejection.Status < 400 || rejection.Status >= 500 {
		return s.roomError(ctx, errors.New("the write rejection must have a 4xx status"), ref)
	}
	if rejection.Errors == nil {
		rejection.Errors = []JSONObject{}
	}
	return s.send(ctx, sessionMessage{Type: replyReject, Ref: ref, Status: rejection.Status, Errors: &rejection.Errors})
}
