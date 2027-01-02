package dovetail

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	busOutputSlots = 128
	busRetryDelay  = 100 * time.Millisecond
)

var (
	errBusGap        = errors.New("the bus lost room events")
	errBusOutputFull = errors.New("the bus output queue is full")
)

type serverBus struct {
	source string
	cancel context.CancelFunc
	queue  chan BusMessage
	bytes  atomic.Int64
	full   chan struct{}

	// available is protected by the server's room mutex.
	available bool
}

func (server *Server) startBus() error {
	if server.options.Bus == nil {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	sub, err := server.options.Bus.Subscribe(ctx)
	if err != nil {
		cancel()
		return fmt.Errorf("subscribe to the bus: %w", err)
	}
	server.bus = &serverBus{
		source: strings.ToLower(rand.Text()), cancel: cancel,
		queue: make(chan BusMessage, busOutputSlots), full: make(chan struct{}, 1), available: true,
	}
	server.busActive = true
	go server.runBus(ctx, sub)
	return nil
}

func (server *Server) runBus(ctx context.Context, sub Subscription) {
	var workers sync.WaitGroup
	workers.Go(func() { server.sendBus(ctx) })
	server.receiveBus(ctx, sub)
	workers.Wait()

	server.mu.Lock()
	defer server.mu.Unlock()
	server.busActive = false
	server.drainIfStopped()
}

// queueBus preserves local room event order. The caller holds the room mutex.
func (server *Server) queueBus(kind BusKind, payload json.RawMessage) {
	bus := server.bus
	if bus == nil || server.stopped.Load() {
		return
	}
	message := BusMessage{Kind: kind, Source: bus.source, Payload: payload}
	size := int64(busMessageSize(message))
	if bus.bytes.Add(size) <= 4*int64(server.limits.MaxMessageBytes) {
		select {
		case bus.queue <- message:
			return
		default:
		}
	}
	bus.bytes.Add(-size)
	select {
	case bus.full <- struct{}{}:
	default:
	}
}

func (server *Server) sendBus(ctx context.Context) {
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-server.bus.full:
			server.report(errBusOutputFull)
		case message := <-server.bus.queue:
			withTimeout, cancel := context.WithTimeout(ctx, server.limits.WriteTimeout)
			err := server.options.Bus.Publish(withTimeout, message)
			cancel()
			server.bus.bytes.Add(-int64(busMessageSize(message)))
			if err != nil && ctx.Err() == nil {
				server.report(fmt.Errorf("publish bus event: %w", err))
			}
		}
	}
}

func (server *Server) receiveBus(ctx context.Context, sub Subscription) {
	for {
		err := server.readBus(ctx, sub)
		if ctx.Err() != nil {
			return
		}
		server.invalidateBusRooms()
		server.invalidateSSEStreams()
		server.report(fmt.Errorf("receive bus events: %w", err))
		sub = server.reconnectBus(ctx)
		if sub == nil {
			return
		}
		server.roomMu.Lock()
		server.bus.available = true
		server.roomMu.Unlock()
	}
}

func (server *Server) readBus(ctx context.Context, sub Subscription) error {
	closed := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(closed)
		server.closeBusSubscription(sub)
	})
	defer func() {
		if stop() {
			server.closeBusSubscription(sub)
			return
		}
		<-closed
	}()
	for ctx.Err() == nil {
		message, err := sub.Next(ctx)
		if err != nil {
			return err
		}
		if message.Source == server.bus.source && message.Kind != BusFrame {
			continue
		}
		if err := server.applyBus(message); err != nil {
			server.report(fmt.Errorf("invalid bus event: %w", err))
		}
	}
	return ctx.Err()
}

func (server *Server) closeBusSubscription(sub Subscription) {
	if err := sub.Close(); err != nil {
		server.report(fmt.Errorf("close bus subscription: %w", err))
	}
}

func (server *Server) reconnectBus(ctx context.Context) Subscription {
	timer := time.NewTicker(busRetryDelay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-timer.C:
			sub, err := server.options.Bus.Subscribe(ctx)
			if err == nil {
				return sub
			}
			if ctx.Err() == nil {
				server.report(fmt.Errorf("resubscribe to the bus: %w", err))
			}
		}
	}
}

func (server *Server) invalidateBusRooms() {
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	server.bus.available = false
	for _, r := range server.rooms {
		r.history = nil
		r.bytes = 0
		server.beginRoomHistory(r)
		for id, timer := range r.remoteAwareness {
			timer.Stop()
			delete(r.remoteAwareness, id)
		}
		for member := range r.members {
			member.output.cancel(errBusGap)
		}
		server.expireIdle(r)
	}
}
