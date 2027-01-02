// Package dovetail provides a Dovetail HTTP handler for a Go host app.
package dovetail

import (
	"context"
	"net/http"
	"sync"
	"sync/atomic"
)

// Server serves the Dovetail routes relative to the path where the host mounts it.
// A Server must not be copied after first use.
type Server struct {
	options Options
	limits  Limits
	stopped atomic.Bool

	mu       sync.Mutex
	sessions map[*session]context.CancelFunc
	drained  chan struct{}

	roomMu       sync.Mutex
	rooms        map[string]*room
	lastSequence uint64

	notificationLocks [64]sync.Mutex
}

// New constructs a server for the host to mount and checks its session limits.
func New(options Options) (*Server, error) {
	limits, err := options.Limits.withDefaults()
	if err != nil {
		return nil, err
	}
	return &Server{
		options:  options,
		limits:   limits,
		rooms:    make(map[string]*room),
		sessions: make(map[*session]context.CancelFunc),
		drained:  make(chan struct{}),
	}, nil
}

// ServeHTTP handles requests after the host removes the mount prefix.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.stopped.Load() {
		http.Error(w, "Dovetail server is shut down", http.StatusServiceUnavailable)
		return
	}

	if s.serveNotifications(w, r) {
		return
	}
	http.Error(w, "Dovetail routes are pending", http.StatusNotImplemented)
}

// Shutdown stops new requests and waits until existing sessions finish. A context
// deadline ends the caller's wait. Session cleanup continues after that deadline.
func (s *Server) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	if !s.stopped.Swap(true) {
		if s.drained == nil {
			s.drained = make(chan struct{})
		}
		s.roomMu.Lock()
		for _, room := range s.rooms {
			s.expireIdle(room)
		}
		s.roomMu.Unlock()
		for _, cancel := range s.sessions {
			cancel()
		}
		if len(s.sessions) == 0 {
			close(s.drained)
		}
	}
	s.mu.Unlock()

	select {
	case <-s.drained:
		return nil
	default:
	}
	select {
	case <-s.drained:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Server) admit(current *session, cancel context.CancelFunc) sessionClose {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped.Load() {
		return closeStopped
	}
	if len(s.sessions) >= s.limits.MaxConnections {
		return closeCapacity
	}
	s.sessions[current] = cancel
	return sessionClose{}
}

func (s *Server) release(current *session) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sessions, current)
	if s.stopped.Load() && len(s.sessions) == 0 {
		close(s.drained)
	}
}

func (s *Server) report(err error) {
	if report := s.options.OnError; report != nil {
		report(err)
	}
}
