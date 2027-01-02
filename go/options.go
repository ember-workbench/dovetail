package dovetail

import "context"

// Options supplies optional host hooks and adapters. Calls for one session run
// in frame order. Hooks can also receive concurrent calls from other sessions,
// HTTP requests, and background work.
type Options struct {
	Limits             Limits
	Authenticate       func(ctx context.Context, token string) (*User, error)
	AllowAnonymous     bool
	Authorize          func(ctx context.Context, user *User, room string, action RoomAction) (bool, error)
	AuthorizeAwareness func(ctx context.Context, user *User, room string, state JSONObject) (JSONObject, bool, error)
	HandleWrite        func(ctx context.Context, write WriteRequest) (WriteResult, error)
	Snapshot           func(ctx context.Context, room string, user *User) ([]Document, error)
	ValidateUpdate     func(ctx context.Context, update UpdateRequest) (bool, error)
	MergeUpdates       func(ctx context.Context, updates [][]byte) ([]byte, error)
	OnSessionEnd       func(ctx context.Context, session SessionInfo) error
	OnError            func(error)
	// Signals enables protocol version 2.
	Signals bool
	// AuthorizeSignal can refuse a signal from a member of the room.
	AuthorizeSignal func(ctx context.Context, user *User, room string) (bool, error)
	// ICEServers gives a version 2 session its ICE configuration.
	ICEServers    func(ctx context.Context, user *User) ([]ICEServer, error)
	Documents     DocumentStore
	Notifications NotificationStore
	Bus           Bus
	// WebSocketOrigins lists additional origin patterns for the WebSocket upgrade.
	WebSocketOrigins []string
}

// User identifies an authenticated host user.
type User struct {
	ID string `json:"id"`
}

// RoomAction identifies the operation that the host authorizes.
type RoomAction uint8

const (
	RoomJoin  RoomAction = iota + 1 // Enter a room.
	RoomWrite                       // Change state in a room.
)

// WriteRequest holds an authorized write and its retry ID.
type WriteRequest struct {
	User      *User
	SessionID string
	ID        string
	Room      string
	Op        StoreOp
}

// WriteResult holds an optional acknowledgment document or a permanent rejection.
// A nil Rejection accepts the write.
type WriteResult struct {
	Document  *Document
	Rejection *Rejection
}

// Rejection holds a 4xx status and the JSON:API errors for a refused write.
type Rejection struct {
	Status int
	Errors []JSONObject
}

// UpdateRequest identifies the document that receives an opaque CRDT update.
type UpdateRequest struct {
	User      *User
	SessionID string
	Room      string
	Doc       string
	Update    []byte
}

// SessionInfo identifies a session that closed and the rooms it had joined.
type SessionInfo struct {
	ID    string
	User  *User
	Rooms []string
}

// ICEServer supplies relay or discovery configuration for a version 2 session.
type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}
