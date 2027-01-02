// Package dovetail provides a Dovetail HTTP handler for a Go host app.
package dovetail

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
)

// Server serves the Dovetail routes relative to the path where the host mounts it.
// A Server must not be copied after first use.
type Server struct {
	options Options
	limits  Limits
	stopped atomic.Bool

	mu        sync.Mutex
	sessions  map[*session]context.CancelFunc
	drained   chan struct{}
	busActive bool

	roomMu       sync.Mutex
	rooms        map[string]*room
	lastSequence uint64

	sseMu             sync.Mutex
	socketIO          *socketIOEndpoint
	sseStreams        map[string]*sseTransport
	bus               *serverBus
	notificationLocks [64]sync.Mutex
}

// New constructs a server for the host to mount and checks its session limits.
func New(options Options) (*Server, error) {
	limits, err := options.Limits.withDefaults()
	if err != nil {
		return nil, err
	}
	if options.Documents == nil {
		options.Documents = &MemoryDocumentStore{}
	}
	if options.Notifications == nil {
		options.Notifications = &MemoryNotificationStore{}
	}
	options.WebSocketOrigins = slices.Clone(options.WebSocketOrigins)
	server := &Server{
		options:    options,
		limits:     limits,
		rooms:      make(map[string]*room),
		sseStreams: make(map[string]*sseTransport),
		sessions:   make(map[*session]context.CancelFunc),
		drained:    make(chan struct{}),
	}
	endpoint, err := server.newSocketIO()
	if err != nil {
		return nil, err
	}
	server.socketIO = endpoint
	if err := server.startBus(); err != nil {
		endpoint.io.Close(nil)
		return nil, err
	}
	return server, nil
}

// ServeHTTP handles requests after the host removes the mount prefix.
func (server *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if server.stopped.Load() {
		http.Error(w, "Dovetail server is shut down", http.StatusServiceUnavailable)
		return
	}

	if r.URL.Path == socketIOPath || r.URL.Path == socketIOPath+"/" {
		server.socketIO.serve(w, r)
		return
	}
	if r.URL.Path == "/ws" {
		server.serveWebSocket(w, r)
		return
	}
	if r.URL.Path == "/sse" {
		server.serveSSE(w, r)
		return
	}
	if server.serveNotifications(w, r) {
		return
	}
	http.Error(w, "Dovetail routes are pending", http.StatusNotImplemented)
}

// Shutdown stops new requests and waits until existing sessions finish. A context
// deadline ends the caller's wait. Session cleanup continues after that deadline.
func (server *Server) Shutdown(ctx context.Context) error {
	server.mu.Lock()
	if !server.stopped.Swap(true) {
		if server.drained == nil {
			server.drained = make(chan struct{})
		}
		server.roomMu.Lock()
		for _, room := range server.rooms {
			server.expireIdle(room)
		}
		server.roomMu.Unlock()
		for _, cancel := range server.sessions {
			cancel()
		}
		if server.bus != nil {
			server.bus.cancel()
		}
		server.drainIfStopped()
	}
	server.mu.Unlock()

	select {
	case <-server.drained:
		return nil
	default:
	}
	select {
	case <-server.drained:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (server *Server) admit(current *session, cancel context.CancelFunc) sessionClose {
	server.mu.Lock()
	defer server.mu.Unlock()
	if server.stopped.Load() {
		return closeStopped
	}
	if len(server.sessions) >= server.limits.MaxConnections {
		return closeCapacity
	}
	server.sessions[current] = cancel
	return sessionClose{}
}

func (server *Server) release(current *session) {
	server.mu.Lock()
	defer server.mu.Unlock()
	delete(server.sessions, current)
	server.drainIfStopped()
}

func (server *Server) drainIfStopped() {
	if server.stopped.Load() && len(server.sessions) == 0 && !server.busActive {
		if server.socketIO != nil {
			go server.stopSocketIO()
			return
		}
		close(server.drained)
	}
}

func (server *Server) report(err error) {
	if report := server.options.OnError; report != nil {
		report(err)
	}
}
