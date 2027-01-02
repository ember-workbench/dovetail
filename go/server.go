// Package dovetail provides a Dovetail HTTP handler for a Go host app.
package dovetail

import (
	"context"
	"net/http"
	"sync/atomic"
)

// Server serves the Dovetail routes relative to the path where the host mounts it.
// A Server must not be copied after first use.
type Server struct {
	stopped atomic.Bool
}

// New constructs a server for the host to mount. In this milestone the routes
// return HTTP 501. Later work connects the host options to the protocol handler.
func New(_ Options) (*Server, error) {
	return &Server{}, nil
}

// ServeHTTP handles requests after the host removes the mount prefix.
func (s *Server) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	if s.stopped.Load() {
		http.Error(w, "Dovetail server is shut down", http.StatusServiceUnavailable)
		return
	}

	http.Error(w, "Dovetail routes are pending", http.StatusNotImplemented)
}

// Shutdown stops new requests to this handler. Repeated and concurrent calls
// are safe. This milestone has no background work, so shutdown returns immediately.
func (s *Server) Shutdown(_ context.Context) error {
	s.stopped.Store(true)
	return nil
}
