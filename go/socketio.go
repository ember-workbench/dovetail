package dovetail

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/zishang520/engine.io/v2/transports"
	enginetypes "github.com/zishang520/engine.io/v2/types"
	socketio "github.com/zishang520/socket.io/v2/socket"
)

const (
	socketIOPath       = "/socket.io"
	socketIOInputSlots = 4
	socketIOFrameEvent = "frame"
	socketIOCloseEvent = "close"
)

type socketIOEndpoint struct {
	io      *socketio.Server
	handler http.Handler
}

type socketIOTransport struct {
	client     *socketio.Socket
	cancel     context.CancelFunc
	input      chan []byte
	admitted   chan bool
	connected  chan struct{}
	wireClosed chan struct{}
	once       sync.Once
	buffered   atomic.Int64
	maxQueued  int64
}

func (server *Server) newSocketIO() (*socketIOEndpoint, error) {
	options := socketio.DefaultServerOptions()
	options.SetServeClient(false)
	options.SetAllowEIO3(false)
	options.SetTransports(enginetypes.NewSet("polling", "websocket"))
	options.SetMaxHttpBufferSize(int64(server.limits.MaxMessageBytes))
	options.SetPingInterval(server.limits.PingInterval)
	options.SetPingTimeout(server.limits.PingInterval)
	options.SetConnectTimeout(server.limits.HelloTimeout)
	io := socketio.NewServer(nil, options)
	io.Use(server.admitSocketIO)
	if err := io.On("connection", onSocketIOConnect); err != nil {
		return nil, fmt.Errorf("register Socket.IO connection handler: %w", err)
	}
	return &socketIOEndpoint{io: io, handler: io.ServeHandler(options)}, nil
}

func (endpoint *socketIOEndpoint) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		w.Header().Set("Allow", "GET, POST")
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
		return
	}
	if !socketIOSameOrigin(r) {
		http.Error(w, http.StatusText(http.StatusForbidden), http.StatusForbidden)
		return
	}
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		ready := make(chan struct{})
		defer close(ready)
		w = socketIOUpgradeWriter{ResponseWriter: w, ready: ready}
	}
	endpoint.handler.ServeHTTP(w, r)
}

type socketIOUpgradeWriter struct {
	http.ResponseWriter
	ready <-chan struct{}
}

func (writer socketIOUpgradeWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, buffer, err := http.NewResponseController(writer.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	return socketIOUpgradeConn{Conn: conn, ready: writer.ready}, buffer, nil
}

type socketIOUpgradeConn struct {
	net.Conn
	ready <-chan struct{}
}

func (conn socketIOUpgradeConn) Read(data []byte) (int, error) {
	// Engine.IO v2 sends the handshake before it attaches all packet handlers.
	// Let the upgrade finish before reading the client's first packet.
	<-conn.ready
	return conn.Conn.Read(data)
}

func socketIOSameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && strings.EqualFold(u.Host, r.Host)
}

func (server *Server) admitSocketIO(client *socketio.Socket, next func(*socketio.ExtendedError)) {
	ctx, cancel := context.WithCancel(context.WithoutCancel(client.Request().Context()))
	transport := &socketIOTransport{
		client: client, cancel: cancel, input: make(chan []byte, socketIOInputSlots),
		admitted: make(chan bool, 1), connected: make(chan struct{}), wireClosed: make(chan struct{}),
		maxQueued: 4 * int64(server.limits.MaxMessageBytes),
	}
	client.SetData(transport)
	if err := transport.listen(); err != nil {
		cancel()
		server.report(err)
		next(socketio.NewExtendedError("socket setup failed", nil))
		return
	}
	go func() {
		defer cancel()
		if err := server.serveStartedSession(ctx, transport, func(startCtx context.Context) error {
			return transport.awaitConnectionWithTimeout(startCtx, server.limits.HelloTimeout)
		}); err != nil && !errors.Is(err, context.Canceled) {
			server.report(err)
		}
	}()
	if !<-transport.admitted {
		next(socketio.NewExtendedError("too many connections", nil))
		return
	}
	next(nil)
}

func onSocketIOConnect(clients ...any) {
	if len(clients) == 0 {
		return
	}
	if client, ok := clients[0].(*socketio.Socket); ok {
		if transport, ok := client.Data().(*socketIOTransport); ok {
			close(transport.connected)
		}
	}
}

func (transport *socketIOTransport) listen() error {
	return errors.Join(
		transport.client.On(socketIOFrameEvent, transport.acceptFrame),
		transport.client.Once("disconnect", func(...any) { transport.cancel() }),
		transport.client.Conn().Once("close", func(...any) {
			close(transport.wireClosed)
			transport.cancel()
		}),
		transport.client.Conn().On("drain", func(...any) { transport.buffered.Store(0) }),
	)
}

func (transport *socketIOTransport) acceptFrame(args ...any) {
	var raw []byte
	if len(args) > 0 {
		if text, ok := args[0].(string); ok {
			raw = []byte(text)
		}
	}
	select {
	case transport.input <- raw:
	default:
		transport.cancel()
	}
}

func (transport *socketIOTransport) awaitConnection(ctx context.Context) error {
	transport.signalAdmission(true)
	select {
	case <-transport.connected:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (transport *socketIOTransport) signalAdmission(accepted bool) {
	transport.once.Do(func() { transport.admitted <- accepted })
}

func (transport *socketIOTransport) Read(ctx context.Context) ([]byte, error) {
	select {
	case raw := <-transport.input:
		return raw, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (transport *socketIOTransport) Send(ctx context.Context, raw []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if transport.buffered.Add(int64(len(raw))) > transport.maxQueued {
		return errOutputFull
	}
	return transport.client.Emit(socketIOFrameEvent, string(raw))
}

func (transport *socketIOTransport) Close(ctx context.Context, code int, reason string) error {
	defer transport.cancel()
	transport.signalAdmission(false)
	conn := transport.client.Conn()
	if transport.client.Disconnected() || conn.ReadyState() != "open" {
		return nil
	}
	err := transport.client.Emit(socketIOCloseEvent, struct {
		Code   int    `json:"code"`
		Reason string `json:"reason"`
	}{code, reason})
	sent := make(chan struct{})
	// Engine.IO closes its WebSocket before pending writes finish. Wait for
	// the transport to send the default namespace's DISCONNECT packet.
	conn.Send(enginetypes.NewStringBufferString("1"), nil, func(transports.Transport) { close(sent) })
	select {
	case <-sent:
	case <-transport.wireClosed:
		return err
	case <-ctx.Done():
	}
	conn.Close(true)
	return err
}

func (server *Server) stopSocketIO() {
	server.socketIO.io.Close(func(err error) {
		if err != nil {
			server.report(fmt.Errorf("close Socket.IO: %w", err))
		}
		close(server.drained)
	})
}

// Keep pending namespace handshakes within the same time as other sessions.
func (transport *socketIOTransport) awaitConnectionWithTimeout(ctx context.Context, duration time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, duration)
	defer cancel()
	return transport.awaitConnection(ctx)
}
