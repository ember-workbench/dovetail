package dovetail

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

type notificationPatch struct {
	id         string
	attributes JSONObject
}

func readNotificationPatch(op StoreOp) (notificationPatch, bool) {
	if op.Kind != StoreUpsert || op.Document == nil {
		return notificationPatch{}, false
	}
	var resource JSONObject
	if err := json.Unmarshal(op.Document.Data, &resource); err != nil || jsonText(resource["type"]) != notificationType {
		return notificationPatch{}, false
	}
	patch := notificationPatch{id: jsonText(resource["id"])}
	if raw, exists := resource["attributes"]; exists {
		if err := json.Unmarshal(raw, &patch.attributes); err != nil {
			return notificationPatch{}, false
		}
	}
	return patch, true
}

func (s *session) writeNotification(ctx context.Context, room, ref string, op StoreOp) error {
	patch, valid := readNotificationPatch(op)
	if !valid || s.user == nil {
		return s.reject(ctx, ref, http.StatusUnprocessableEntity, "A per-user room takes only notification upserts.")
	}

	reply, err := s.queueNotificationWrite(ctx, room, ref, patch)
	if err != nil {
		return s.feedError(ctx, ref, err)
	}
	if reply.done == nil {
		return s.reject(ctx, ref, http.StatusNotFound, "Not found.")
	}
	return reply.wait(ctx)
}

func (s *session) queueNotificationWrite(ctx context.Context, room, ref string, patch notificationPatch) (outgoingFrame, error) {
	store, lock, err := s.server.notificationStore(s.user.ID)
	if err != nil {
		return outgoingFrame{}, err
	}
	lock.Lock()
	defer lock.Unlock()

	n, err := applyNotificationPatch(ctx, store, s.user.ID, patch)
	if err != nil || n == nil {
		return outgoingFrame{}, err
	}
	doc, err := notificationDoc(*n)
	if err != nil {
		return outgoingFrame{}, err
	}
	return s.queueWrite(room, ref, StoreOp{Kind: StoreUpsert, Document: doc}, doc)
}

func applyNotificationPatch(ctx context.Context, store NotificationStore, userID string, patch notificationPatch) (*Notification, error) {
	current, err := store.Get(ctx, userID, patch.id)
	if err != nil {
		return nil, fmt.Errorf("get notification: %w", err)
	}
	if current == nil {
		return nil, nil
	}
	fields := [...]struct {
		key   NotificationTime
		old   *time.Time
		input string
	}{
		{NotificationReadAt, current.ReadAt, jsonText(patch.attributes["readAt"])},
		{NotificationSeenAt, current.SeenAt, jsonText(patch.attributes["seenAt"])},
		{NotificationArchivedAt, current.ArchivedAt, jsonText(patch.attributes["archivedAt"])},
	}
	changes := make(NotificationChanges, len(fields))
	for _, field := range fields {
		if field.old != nil || field.input == "" {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, field.input)
		if err != nil {
			return nil, fmt.Errorf("parse notification time: %w", err)
		}
		changes[field.key] = &at
	}
	changed, err := store.Update(ctx, userID, patch.id, changes)
	if err != nil {
		return nil, fmt.Errorf("update notification: %w", err)
	}
	return changed, nil
}
