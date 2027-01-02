package dovetail

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type websocketResponse struct {
	http.ResponseWriter
	socket net.Conn
}

func (w *websocketResponse) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, buffer, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.socket = conn
	}
	return conn, buffer, err
}

type websocketInput struct {
	data []byte
	err  error
}

type websocketTransport struct {
	conn   *websocket.Conn
	socket net.Conn
	input  chan websocketInput
	stop   chan struct{}
	once   sync.Once
}

func (server *Server) serveWebSocket(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
		return
	}
	response := &websocketResponse{ResponseWriter: w}
	conn, err := websocket.Accept(response, r, &websocket.AcceptOptions{
		OriginPatterns: server.options.WebSocketOrigins,
	})
	if err != nil {
		// Accept wrote the HTTP refusal.
		return
	}
	conn.SetReadLimit(int64(server.limits.MaxMessageBytes))
	transport := &websocketTransport{
		conn: conn, socket: response.socket,
		input: make(chan websocketInput, 1), stop: make(chan struct{}),
	}

	// Keep request values for host hooks. The session owns cancellation after the upgrade.
	ctx := context.WithoutCancel(r.Context())
	var workers sync.WaitGroup
	workers.Go(func() { transport.readFrames(ctx) })
	workers.Go(func() { transport.heartbeat(ctx, server.limits.PingInterval) })
	err = server.serveSession(ctx, transport)
	workers.Wait()
	if err != nil {
		server.report(err)
	}
}

func (transport *websocketTransport) Read(ctx context.Context) ([]byte, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case frame := <-transport.input:
		return frame.data, frame.err
	}
}

func (transport *websocketTransport) Send(ctx context.Context, raw []byte) error {
	return transport.conn.Write(ctx, websocket.MessageText, raw)
}

func (transport *websocketTransport) Close(ctx context.Context, code int, reason string) error {
	transport.once.Do(func() { close(transport.stop) })
	if deadline, ok := ctx.Deadline(); ok {
		if err := transport.socket.SetDeadline(deadline); err != nil && !errors.Is(err, net.ErrClosed) {
			// If the socket cannot set a deadline, close it without the handshake.
			return errors.Join(err, transport.conn.CloseNow())
		}
	}
	err := transport.conn.Close(websocket.StatusCode(code), reason)
	if errors.Is(err, net.ErrClosed) || errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return nil
	}
	return err
}

func (transport *websocketTransport) readFrames(ctx context.Context) {
	for {
		// Read independently of the session deadline so the session can send its close code.
		kind, raw, err := transport.conn.Read(ctx)
		if err != nil {
			err = websocketReadError(err)
		}
		if kind != websocket.MessageText {
			// The session parser refuses a binary frame as an invalid message.
			raw = nil
		}
		select {
		case <-transport.stop:
			return
		case transport.input <- websocketInput{data: raw, err: err}:
		}
		if err != nil {
			return
		}
	}
}

func websocketReadError(err error) error {
	if websocket.CloseStatus(err) != -1 || errors.Is(err, net.ErrClosed) || errors.Is(err, websocket.ErrMessageTooBig) {
		return io.EOF
	}
	return err
}

func (transport *websocketTransport) heartbeat(ctx context.Context, interval time.Duration) {
	timer := time.NewTicker(interval)
	defer timer.Stop()
	for {
		select {
		case <-transport.stop:
			return
		case <-timer.C:
			ping, cancel := context.WithTimeout(ctx, interval)
			err := transport.conn.Ping(ping)
			cancel()
			if err != nil {
				select {
				case <-transport.stop:
				default:
					// A peer without a pong cannot complete a close handshake.
					_ = transport.conn.CloseNow()
				}
				return
			}
		}
	}
}
