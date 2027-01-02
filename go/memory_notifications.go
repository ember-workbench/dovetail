package dovetail

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"sync"
	"time"
)

// MemoryNotificationStore stores notifications in one process. The zero value is ready to use.
type MemoryNotificationStore struct {
	mu    sync.RWMutex
	users map[string][]Notification
}

// Add appends a new notification for one user. An ID must be unique for that user.
func (store *MemoryNotificationStore) Add(ctx context.Context, userID string, notification Notification) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if store.users == nil {
		store.users = make(map[string][]Notification)
	}
	items := store.users[userID]
	if findNotification(items, notification.ID) >= 0 {
		return errors.New("the user already has a notification with that ID")
	}
	store.users[userID] = append(items, copyNotification(notification))
	return nil
}

// Get returns a copy of the notification, or nil when it is absent.
func (store *MemoryNotificationStore) Get(ctx context.Context, userID, id string) (*Notification, error) {
	store.mu.RLock()
	defer store.mu.RUnlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	items := store.users[userID]
	index := findNotification(items, id)
	if index < 0 {
		return nil, nil
	}
	notification := copyNotification(items[index])
	return &notification, nil
}

// List returns matching notifications in newest-first order.
func (store *MemoryNotificationStore) List(ctx context.Context, userID string, query NotificationQuery) (NotificationPage, error) {
	store.mu.RLock()
	defer store.mu.RUnlock()
	if err := ctx.Err(); err != nil {
		return NotificationPage{}, err
	}
	items := store.users[userID]
	end := len(items)
	if query.Before != "" {
		end = max(0, findNotification(items, query.Before))
	}
	limit := min(max(query.Limit, 1), 100)
	if query.Limit == 0 {
		limit = 20
	}
	page := NotificationPage{Data: make([]Notification, 0, min(end, limit))}
	for index := end - 1; index >= 0; index-- {
		n := items[index]
		if !matchesNotification(n, query.Filter) {
			continue
		}
		if len(page.Data) == limit {
			page.Next = page.Data[limit-1].ID
			break
		}
		page.Data = append(page.Data, copyNotification(n))
	}
	return page, nil
}

// Update changes the supplied time fields and returns a copy of the result.
func (store *MemoryNotificationStore) Update(ctx context.Context, userID, id string, changes NotificationChanges) (*Notification, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	items := store.users[userID]
	index := findNotification(items, id)
	if index < 0 {
		return nil, nil
	}
	n := &items[index]
	for field, value := range changes {
		switch field {
		case NotificationReadAt:
			n.ReadAt = copyTime(value)
		case NotificationSeenAt:
			n.SeenAt = copyTime(value)
		case NotificationArchivedAt:
			n.ArchivedAt = copyTime(value)
		}
	}
	result := copyNotification(*n)
	return &result, nil
}

// MarkAllRead marks each active unread notification and returns the changed records.
func (store *MemoryNotificationStore) MarkAllRead(ctx context.Context, userID string, at time.Time) ([]Notification, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var changed []Notification
	items := store.users[userID]
	for i, n := range items {
		if matchesNotification(n, NotificationUnread) {
			items[i].ReadAt = &at
			changed = append(changed, copyNotification(items[i]))
		}
	}
	return changed, nil
}

// UnreadCount returns the number of active unread notifications.
func (store *MemoryNotificationStore) UnreadCount(ctx context.Context, userID string) (int, error) {
	store.mu.RLock()
	defer store.mu.RUnlock()
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	count := 0
	for _, n := range store.users[userID] {
		if matchesNotification(n, NotificationUnread) {
			count++
		}
	}
	return count, nil
}

func findNotification(items []Notification, id string) int {
	return slices.IndexFunc(items, func(n Notification) bool { return n.ID == id })
}

func matchesNotification(n Notification, filter NotificationFilter) bool {
	switch filter {
	case NotificationAll:
		return n.ArchivedAt == nil
	case NotificationUnread:
		return n.ArchivedAt == nil && n.ReadAt == nil
	case NotificationArchived:
		return n.ArchivedAt != nil
	}
	return false
}

func copyNotification(n Notification) Notification {
	n.ReadAt = copyTime(n.ReadAt)
	n.SeenAt = copyTime(n.SeenAt)
	n.ArchivedAt = copyTime(n.ArchivedAt)
	if n.Attributes != nil {
		fields := make(JSONObject, len(n.Attributes))
		for key, value := range n.Attributes {
			fields[key] = bytes.Clone(value)
		}
		n.Attributes = fields
	}
	return n
}

func copyTime(value *time.Time) *time.Time {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}
