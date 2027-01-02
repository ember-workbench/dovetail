package dovetail

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	sseConnectionHeader = "Dovetail-Connection"
	sseHeartbeat        = 15 * time.Second
	sseInputSlots       = 4
)

type sseFrame struct {
	Connection string `json:"connection"`
	Auth       string `json:"auth"`
	Text       string `json:"text"`
}

type sseTransport struct {
	server     *Server
	id         string
	auth       string
	writer     http.ResponseWriter
	controller *http.ResponseController
	cancel     context.CancelFunc
	input      chan []byte
	heartbeat  *time.Ticker
	writeMu    sync.Mutex
}

func (server *Server) serveSSE(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		server.openSSE(w, r)
	case http.MethodPost:
		server.postSSE(w, r)
	default:
		w.Header().Set("Allow", "GET, POST")
		writeNotificationError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (server *Server) openSSE(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stream := &sseTransport{
		server: server, id: rand.Text(), auth: sseAuth(r.Header.Get("Authorization")),
		writer: w, controller: http.NewResponseController(w), cancel: cancel,
		input: make(chan []byte, sseInputSlots), heartbeat: time.NewTicker(sseHeartbeat),
	}
	defer stream.heartbeat.Stop()

	started := false
	err := server.serveStartedSession(ctx, stream, func(startCtx context.Context) error {
		server.sseMu.Lock()
		server.sseStreams[stream.id] = stream
		server.sseMu.Unlock()
		started = true
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		return stream.write(startCtx, "event: open\ndata: {\"connection\":\""+stream.id+"\"}\n\n")
	})
	if !started && r.Context().Err() == nil {
		writeNotificationError(w, http.StatusServiceUnavailable, "Too many connections")
	}
	if err != nil && r.Context().Err() == nil {
		server.report(err)
	}
}

func (server *Server) postSSE(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, int64(server.limits.MaxMessageBytes)))
	if err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			writeNotificationError(w, http.StatusRequestEntityTooLarge, "Frame too large")
		} else {
			writeNotificationError(w, http.StatusBadRequest, "Invalid request body")
		}
		return
	}
	if !utf8.Valid(raw) {
		// Keep an invalid frame invalid when JSON encodes it for the bus.
		raw = nil
	}
	frame := sseFrame{
		Connection: r.Header.Get(sseConnectionHeader), Auth: sseAuth(r.Header.Get("Authorization")), Text: string(raw),
	}
	if server.bus != nil {
		if err := server.publishSSEFrame(r.Context(), frame); err != nil {
			server.report(err)
			writeNotificationError(w, http.StatusServiceUnavailable, "Service unavailable")
			return
		}
		w.WriteHeader(http.StatusAccepted)
		return
	}
	status := server.deliverSSEFrame(frame, false)
	if status != http.StatusAccepted {
		writeNotificationError(w, status, http.StatusText(status))
		return
	}
	w.WriteHeader(status)
}

func sseAuth(header string) string {
	digest := sha256.Sum256([]byte(header))
	return hex.EncodeToString(digest[:])
}

func (server *Server) publishSSEFrame(ctx context.Context, frame sseFrame) error {
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, server.limits.WriteTimeout)
	defer cancel()
	return server.options.Bus.Publish(ctx, BusMessage{Kind: BusFrame, Source: server.bus.source, Payload: payload})
}

func (server *Server) applySSEFrame(payload json.RawMessage) error {
	if int64(len(payload)) > 6*int64(server.limits.MaxMessageBytes)+512 {
		return errors.New("the SSE bus event exceeds the frame size limit")
	}
	var frame sseFrame
	if err := json.Unmarshal(payload, &frame); err != nil {
		return err
	}
	if len(frame.Text) > server.limits.MaxMessageBytes {
		return errors.New("the SSE bus frame exceeds the frame size limit")
	}
	// A remote POST already has a response. The owning server closes a stream
	// if the proof does not match or the stream cannot take the frame.
	server.deliverSSEFrame(frame, true)
	return nil
}

func (server *Server) deliverSSEFrame(frame sseFrame, fromBus bool) int {
	server.sseMu.Lock()
	defer server.sseMu.Unlock()
	stream := server.sseStreams[frame.Connection]
	if stream == nil {
		return http.StatusNotFound
	}
	if subtle.ConstantTimeCompare([]byte(stream.auth), []byte(frame.Auth)) != 1 {
		if fromBus {
			stream.cancel()
		}
		return http.StatusForbidden
	}
	select {
	case stream.input <- []byte(frame.Text):
		return http.StatusAccepted
	default:
		stream.cancel()
		return http.StatusServiceUnavailable
	}
}

func (server *Server) invalidateSSEStreams() {
	server.sseMu.Lock()
	defer server.sseMu.Unlock()
	for _, stream := range server.sseStreams {
		stream.cancel()
	}
}

func (stream *sseTransport) Read(ctx context.Context) ([]byte, error) {
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case raw := <-stream.input:
			return raw, nil
		case <-stream.heartbeat.C:
			if err := stream.write(ctx, ": heartbeat\n\n"); err != nil {
				return nil, err
			}
		}
	}
}

func (stream *sseTransport) Send(ctx context.Context, raw []byte) error {
	return stream.write(ctx, "data: "+string(raw)+"\n\n")
}

func (stream *sseTransport) write(ctx context.Context, text string) error {
	stream.writeMu.Lock()
	defer stream.writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	deadline := time.Now().Add(stream.server.limits.WriteTimeout)
	if supplied, ok := ctx.Deadline(); ok && supplied.Before(deadline) {
		deadline = supplied
	}
	if err := stream.controller.SetWriteDeadline(deadline); err != nil {
		return err
	}
	_, writeErr := io.WriteString(stream.writer, text)
	if writeErr == nil {
		writeErr = stream.controller.Flush()
	}
	return errors.Join(writeErr, stream.controller.SetWriteDeadline(time.Time{}))
}

func (stream *sseTransport) Close(context.Context, int, string) error {
	stream.server.sseMu.Lock()
	defer stream.server.sseMu.Unlock()
	delete(stream.server.sseStreams, stream.id)
	stream.cancel()
	return nil
}
