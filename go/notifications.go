package dovetail

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"maps"
	"sync"
	"time"
)

var errNotificationsUnavailable = errors.New("the notification store is unavailable")

type notificationRelationship struct {
	Data ResourceIdentifier `json:"data"`
}

type wireNotification struct {
	Type          string                              `json:"type"`
	ID            string                              `json:"id"`
	Attributes    JSONObject                          `json:"attributes"`
	Relationships map[string]notificationRelationship `json:"relationships"`
}

func notificationResource(n Notification) wireNotification {
	attributes := make(JSONObject, len(n.Attributes)+5)
	maps.Copy(attributes, n.Attributes)
	attributes["verb"] = jsonString(n.Verb)
	attributes["createdAt"] = notificationDate(&n.CreatedAt)
	attributes["readAt"] = notificationDate(n.ReadAt)
	attributes["seenAt"] = notificationDate(n.SeenAt)
	attributes["archivedAt"] = notificationDate(n.ArchivedAt)
	return wireNotification{
		Type: notificationType, ID: n.ID, Attributes: attributes,
		Relationships: map[string]notificationRelationship{
			"actor": {Data: n.Actor}, "target": {Data: n.Target},
		},
	}
}

func notificationDate(at *time.Time) json.RawMessage {
	if at == nil {
		return json.RawMessage("null")
	}
	return jsonString(at.UTC().Format(time.RFC3339Nano))
}

func notificationDoc(n Notification) (*Document, error) {
	raw, err := json.Marshal(notificationResource(n))
	if err != nil {
		return nil, fmt.Errorf("encode notification: %w", err)
	}
	return &Document{Data: raw}, nil
}

func (server *Server) notificationStore(userID string) (NotificationStore, *sync.Mutex, error) {
	if server.stopped.Load() {
		return nil, nil, errStopped
	}
	if userID == "" {
		return nil, nil, errors.New("a notification needs a user ID")
	}
	if server.options.Notifications == nil {
		return nil, nil, errNotificationsUnavailable
	}
	// Keep each user's changes and feed in order within this server.
	index := crc32.ChecksumIEEE([]byte(userID)) % uint32(len(server.notificationLocks))
	return server.options.Notifications, &server.notificationLocks[index], nil
}

// Notify stores a new notification and sends it to the recipient's room.
// An empty ID selects a new ID. The server sets the creation and state times.
func (server *Server) Notify(ctx context.Context, userID string, n Notification) (Notification, error) {
	store, lock, err := server.notificationStore(userID)
	if err != nil {
		return Notification{}, err
	}
	lock.Lock()
	defer lock.Unlock()

	if n.ID == "" {
		n.ID = rand.Text()
	}
	n.CreatedAt = time.Now().UTC()
	n.ReadAt, n.SeenAt, n.ArchivedAt = nil, nil, nil
	doc, err := notificationDoc(n)
	if err != nil {
		return Notification{}, err
	}
	room := userRoomPrefix + userID
	op, err := server.encodeOp(room, StoreOp{Kind: StoreUpsert, Document: doc})
	if err != nil {
		return Notification{}, err
	}
	if err := store.Add(ctx, userID, n); err != nil {
		return Notification{}, fmt.Errorf("add notification: %w", err)
	}
	_, err = server.publishFeed(room, []json.RawMessage{op})
	return n, err
}

// MarkRead marks a notification as read. It returns nil when the user has no
// notification with the given ID.
func (server *Server) MarkRead(ctx context.Context, userID, id string) (*Notification, error) {
	now := time.Now().UTC()
	return server.changeNotification(ctx, userID, id, NotificationChanges{NotificationReadAt: &now})
}

// Archive archives a notification. It returns nil when the user has no
// notification with the given ID.
func (server *Server) Archive(ctx context.Context, userID, id string) (*Notification, error) {
	now := time.Now().UTC()
	return server.changeNotification(ctx, userID, id, NotificationChanges{NotificationArchivedAt: &now})
}

func (server *Server) changeNotification(ctx context.Context, userID, id string, changes NotificationChanges) (*Notification, error) {
	store, lock, err := server.notificationStore(userID)
	if err != nil {
		return nil, err
	}
	lock.Lock()
	defer lock.Unlock()

	changed, err := store.Update(ctx, userID, id, changes)
	if err != nil {
		return nil, fmt.Errorf("update notification: %w", err)
	}
	if changed == nil {
		return nil, nil
	}
	doc, err := notificationDoc(*changed)
	if err != nil {
		return changed, err
	}
	_, err = server.Publish(userRoomPrefix+userID, *doc)
	return changed, err
}

// MarkAllRead marks the user's active unread notifications as read. It returns
// the number of notifications the store changed.
func (server *Server) MarkAllRead(ctx context.Context, userID string) (int, error) {
	store, lock, err := server.notificationStore(userID)
	if err != nil {
		return 0, err
	}
	lock.Lock()
	defer lock.Unlock()

	changed, err := store.MarkAllRead(ctx, userID, time.Now().UTC())
	if err != nil {
		return 0, fmt.Errorf("mark notifications read: %w", err)
	}
	return len(changed), server.publishNotifications(userRoomPrefix+userID, changed)
}

const maxFeedOps = 1000 // The maxOps limit in packages/protocol/src/parse.ts.

func (server *Server) publishNotifications(room string, notifications []Notification) error {
	if len(notifications) == 0 {
		return nil
	}
	const placeholder = "null"
	envelope, err := json.Marshal(feedMessage(room, server.longestCursor(), []json.RawMessage{json.RawMessage(placeholder)}))
	if err != nil {
		return err
	}
	budget := server.limits.MaxMessageBytes - len(envelope) + len(placeholder) + 1

	var ops []json.RawMessage
	bytes := 0
	for _, n := range notifications {
		doc, err := notificationDoc(n)
		if err != nil {
			return err
		}
		op, err := server.encodeOp(room, StoreOp{Kind: StoreUpsert, Document: doc})
		if err != nil {
			return err
		}
		if len(ops) == maxFeedOps || bytes+len(op)+1 > budget {
			if _, err := server.publishFeed(room, ops); err != nil {
				return err
			}
			ops, bytes = ops[:0], 0
		}
		ops = append(ops, op)
		bytes += len(op) + 1
	}
	_, err = server.publishFeed(room, ops)
	return err
}
