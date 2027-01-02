package dovetail

import (
	"context"
	"encoding/json"
)

// Bus carries events between Dovetail servers. Delivery is ordered for each
// publisher while the subscription is healthy. Subscribe returns an active subscription.
// Each completed Publish precedes a Publish that starts later, also across publishers.
// The Subscribe context stays active until the server stops. Publish and Next honor cancellation.
type Bus interface {
	Publish(ctx context.Context, message BusMessage) error
	Subscribe(ctx context.Context) (Subscription, error)
}

// Subscription receives bus events. Next reports delivery gaps as errors.
// Close is idempotent and unblocks Next.
type Subscription interface {
	Next(ctx context.Context) (BusMessage, error)
	Close() error
}

// BusKind identifies the event in a bus message.
type BusKind uint8

const (
	BusFeed      BusKind = iota + 1 // A feed change.
	BusDocUpdate                    // A stored document update.
	BusAwareness                    // An awareness change.
	BusFrame                        // A frame to the owner of an SSE stream.
	BusSignal                       // A signal to one session.
)

// BusMessage carries one event and identifies its source process.
type BusMessage struct {
	Kind    BusKind
	Source  string
	Payload json.RawMessage
}
