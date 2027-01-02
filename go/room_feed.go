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
	var fields JSONObject
	if err := json.Unmarshal(raw, &fields); err != nil {
		return StoreOp{}, err
	}
	switch wireOpKind(jsonText(fields["op"])) {
	case wireUpsert:
		doc, err := decodeWriteDocument(fields["document"])
		return StoreOp{Kind: StoreUpsert, Document: doc}, err
	case wireDelete:
		var ref JSONObject
		if err := json.Unmarshal(fields["ref"], &ref); err != nil {
			return StoreOp{}, err
		}
		return StoreOp{Kind: StoreDelete, Ref: &ResourceIdentifier{
			Type: jsonText(ref["type"]), ID: jsonText(ref["id"]),
		}}, nil
	default:
		return StoreOp{}, errors.New("unknown store operation")
	}
}

func decodeWriteDocument(raw json.RawMessage) (*Document, error) {
	var fields JSONObject
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	doc := &Document{Data: fields["data"]}
	if included, exists := fields["included"]; exists {
		if err := json.Unmarshal(included, &doc.Included); err != nil {
			return nil, err
		}
	}
	if meta, exists := fields["meta"]; exists {
		if err := json.Unmarshal(meta, &doc.Meta); err != nil {
			return nil, err
		}
	}
	return doc, nil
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
	feed, err := json.Marshal(feedMessage(room, server.longestCursor(), []json.RawMessage{raw}))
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
		if jsonText(resource["type"]) == notificationType {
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
		if jsonText(resource["type"]) == notificationType {
			return true
		}
	}
	return false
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
	return server.publishFeed(name, []json.RawMessage{raw})
}

func feedMessage(name, at string, ops []json.RawMessage) sessionMessage {
	return sessionMessage{Type: replyFeed, Room: name, Cursor: at, Ops: ops}
}

func (server *Server) publishFeed(name string, ops []json.RawMessage) (string, error) {
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	if server.stopped.Load() {
		return "", errStopped
	}
	return server.deliverFeed(server.room(name), ops, nil, true)
}

func (server *Server) deliverFeed(r *room, ops []json.RawMessage, except *session, publish bool) (string, error) {
	at := server.appendFeed(r, ops)
	raw, err := json.Marshal(feedMessage(r.name, at, ops))
	if err != nil {
		return "", err
	}
	r.relay(raw, except)
	if publish {
		server.queueBus(BusFeed, raw)
	}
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
		return s.writeNotification(ctx, name, frame.id, op)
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
	reply, err := s.queueWrite(name, ref, op, document)
	if err != nil {
		return s.feedError(ctx, ref, err)
	}
	return reply.wait(ctx)
}

func (s *session) queueWrite(name, ref string, op StoreOp, document *Document) (outgoingFrame, error) {
	raw, err := s.server.encodeOp(name, op)
	if err != nil {
		return outgoingFrame{}, err
	}
	server := s.server
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	at, err := server.deliverFeed(s.rooms[name], []json.RawMessage{raw}, s, true)
	if err != nil {
		return outgoingFrame{}, err
	}
	return s.queueReply(sessionMessage{Type: replyAck, Ref: ref, Cursor: at, Document: document})
}

func (s *session) feedError(ctx context.Context, ref string, err error) error {
	var frameErr *frameError
	switch {
	case errors.Is(err, errOutputFull):
		return err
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
