package dovetail

import (
	"bytes"
	"context"
	"errors"
	"io"
	"sync"
)

const (
	memoryBusSlots = 128
	memoryBusBytes = 4 * 1024 * 1024
)

var errMemoryBusGap = errors.New("the memory bus subscription fell behind")

// MemoryBus connects server instances in one process. The zero value is ready to use.
// A subscriber that exceeds its queue limit receives a delivery gap.
type MemoryBus struct {
	mu   sync.Mutex
	subs map[*memorySubscription]struct{}
}

type memorySubscription struct {
	bus   *MemoryBus
	queue chan BusMessage
	done  chan struct{}
	bytes int
	err   error
}

// Subscribe starts a subscription before it returns.
func (bus *MemoryBus) Subscribe(ctx context.Context) (Subscription, error) {
	bus.mu.Lock()
	defer bus.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if bus.subs == nil {
		bus.subs = make(map[*memorySubscription]struct{})
	}
	sub := &memorySubscription{bus: bus, queue: make(chan BusMessage, memoryBusSlots), done: make(chan struct{})}
	bus.subs[sub] = struct{}{}
	return sub, nil
}

// Publish gives each active subscriber its own copy of the event.
func (bus *MemoryBus) Publish(ctx context.Context, message BusMessage) error {
	bus.mu.Lock()
	defer bus.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	size := busMessageSize(message)
	for sub := range bus.subs {
		if len(sub.queue) == cap(sub.queue) || size > memoryBusBytes-sub.bytes {
			sub.close(errMemoryBusGap)
			continue
		}
		copy := message
		copy.Payload = bytes.Clone(message.Payload)
		sub.queue <- copy
		sub.bytes += size
	}
	return nil
}

func (sub *memorySubscription) Next(ctx context.Context) (BusMessage, error) {
	select {
	case <-ctx.Done():
		return BusMessage{}, ctx.Err()
	case <-sub.done:
		return BusMessage{}, sub.err
	case message := <-sub.queue:
		sub.bus.mu.Lock()
		defer sub.bus.mu.Unlock()
		sub.bytes -= busMessageSize(message)
		if sub.err != nil {
			return BusMessage{}, sub.err
		}
		return message, nil
	}
}

func (sub *memorySubscription) Close() error {
	sub.bus.mu.Lock()
	defer sub.bus.mu.Unlock()
	sub.close(io.EOF)
	return nil
}

func (sub *memorySubscription) close(err error) {
	if sub.err == nil {
		sub.err = err
		delete(sub.bus.subs, sub)
		close(sub.done)
	}
}

func busMessageSize(message BusMessage) int {
	return 1 + len(message.Source) + len(message.Payload)
}
