package dovetail

import (
	"context"
	"time"
)

// DocumentStore persists opaque document updates. Appends to one document are
// atomic, and loads return committed updates in append order. Copy update bytes
// that the store retains.
type DocumentStore interface {
	Append(ctx context.Context, room, doc string, update []byte) error
	Load(ctx context.Context, room, doc string) ([][]byte, error)
}

// NotificationStore persists private notifications. Each method is scoped to
// one user. Update and MarkAllRead apply their changes atomically for that user.
// Get and Update return nil when the user has no notification with that ID.
// List cursors stay valid across changes to the read-state filter.
type NotificationStore interface {
	Add(ctx context.Context, userID string, notification Notification) error
	Get(ctx context.Context, userID, id string) (*Notification, error)
	List(ctx context.Context, userID string, query NotificationQuery) (NotificationPage, error)
	Update(ctx context.Context, userID, id string, changes NotificationChanges) (*Notification, error)
	MarkAllRead(ctx context.Context, userID string, at time.Time) ([]Notification, error)
	UnreadCount(ctx context.Context, userID string) (int, error)
}

// Notification is a private JSON:API notification. Attributes holds extra fields.
type Notification struct {
	ID         string
	Verb       string
	Actor      ResourceIdentifier
	Target     ResourceIdentifier
	CreatedAt  time.Time
	ReadAt     *time.Time
	SeenAt     *time.Time
	ArchivedAt *time.Time
	Attributes JSONObject
}

// NotificationTime names a field that the user can change.
type NotificationTime uint8

const (
	NotificationReadAt     NotificationTime = iota + 1 // When the user read the notification.
	NotificationSeenAt                                 // When the user saw the notification.
	NotificationArchivedAt                             // When the user archived the notification.
)

// NotificationChanges updates only the supplied fields. A nil value clears a field.
type NotificationChanges map[NotificationTime]*time.Time

// NotificationFilter selects the notifications to include in a list.
type NotificationFilter uint8

const (
	NotificationAll      NotificationFilter = iota // Each active notification.
	NotificationUnread                             // Each active notification with no read time.
	NotificationArchived                           // Each archived notification.
)

// NotificationQuery requests a page in newest-first order.
type NotificationQuery struct {
	Filter NotificationFilter
	Before string
	Limit  int
}

// NotificationPage gives a page of notifications and a cursor for the next page.
// An empty cursor means there are no more notifications.
type NotificationPage struct {
	Data []Notification
	Next string
}
