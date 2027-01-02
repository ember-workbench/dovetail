package dovetail

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"testing"
	"time"
)

type busDelivery struct {
	message BusMessage
	err     error
}

type testBusSubscription struct {
	deliveries chan busDelivery
	done       chan struct{}
	closeOnce  sync.Once
}

func (sub *testBusSubscription) Next(ctx context.Context) (BusMessage, error) {
	select {
	case delivery := <-sub.deliveries:
		return delivery.message, delivery.err
	case <-sub.done:
		return BusMessage{}, errors.New("test subscription closed")
	case <-ctx.Done():
		return BusMessage{}, ctx.Err()
	}
}

func (sub *testBusSubscription) Close() error {
	sub.closeOnce.Do(func() { close(sub.done) })
	return nil
}

type testFanout struct {
	mu     sync.Mutex
	subs   []*testBusSubscription
	added  chan *testBusSubscription
	verify func(context.Context, BusMessage) error
}

func (bus *testFanout) Subscribe(context.Context) (Subscription, error) {
	sub := &testBusSubscription{deliveries: make(chan busDelivery, 32), done: make(chan struct{})}
	bus.mu.Lock()
	bus.subs = append(bus.subs, sub)
	bus.mu.Unlock()
	if bus.added != nil {
		bus.added <- sub
	}
	return sub, nil
}

func (bus *testFanout) Publish(ctx context.Context, message BusMessage) error {
	if bus.verify != nil {
		if err := bus.verify(ctx, message); err != nil {
			return err
		}
	}
	bus.mu.Lock()
	defer bus.mu.Unlock()
	for _, sub := range bus.subs {
		select {
		case <-sub.done:
			continue
		default:
		}
		select {
		case sub.deliveries <- busDelivery{message: message}:
		case <-sub.done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

func TestBusFeedOrderReplayAndReset(t *testing.T) {
	t.Parallel()
	bus := &MemoryBus{}
	left := newTestServer(t, Options{Bus: bus})
	right := newTestServer(t, Options{Bus: bus})
	writer, _, _ := newRoomPeer(t, left, helloFrame)
	reader, _, _ := newRoomPeer(t, right, helloFrame)
	writer.in <- joinFrame("shared", "")
	reader.in <- joinFrame("shared", "")
	leftBefore := writer.expect(t, replyAck)
	rightBefore := reader.expect(t, replyAck)
	if leftBefore.Cursor == rightBefore.Cursor {
		t.Error("different servers issued the same initial cursor")
	}
	if _, err := left.Publish("shared", Document{Data: json.RawMessage(`{"type":"notes","id":"first"}`)}); err != nil {
		t.Fatal(err)
	}
	writer.expect(t, replyFeed)
	writer.in <- writeFrame("shared", "write", `{"data":{"type":"notes","id":"second"}}`)
	writer.expect(t, replyAck)

	var newest string
	for _, id := range []string{"first", "second"} {
		feed := reader.expect(t, replyFeed)
		checkBusFeedID(t, feed, id)
		newest = feed.Cursor
	}
	reconnect, _, _ := newRoomPeer(t, right, helloFrame)
	reconnect.in <- joinFrame("shared", rightBefore.Cursor)
	if ack := reconnect.expect(t, replyAck); ack.Reset || ack.Cursor != newest {
		t.Errorf("wrong local replay acknowledgment: %+v", ack)
	}
	checkBusFeedID(t, reconnect.expect(t, replyFeed), "first")
	checkBusFeedID(t, reconnect.expect(t, replyFeed), "second")
	reconnect.in <- joinFrame("shared", leftBefore.Cursor)
	if ack := reconnect.expect(t, replyAck); !ack.Reset || ack.Cursor != newest {
		t.Errorf("wrong foreign cursor acknowledgment: %+v", ack)
	}
}

func checkBusFeedID(t *testing.T, feed roomTestReply, id string) {
	t.Helper()
	var document struct {
		Data ResourceIdentifier `json:"data"`
	}
	if len(feed.Ops) != 1 {
		t.Fatalf("wrong feed: %+v", feed)
	}
	if err := json.Unmarshal(feed.Ops[0]["document"], &document); err != nil || document.Data.ID != id {
		t.Errorf("got %+v, %v, want resource %s", document, err, id)
	}
}

func TestBusDocumentCommitAndAwareness(t *testing.T) {
	t.Parallel()
	store := &MemoryDocumentStore{}
	bus := &testFanout{verify: func(ctx context.Context, message BusMessage) error {
		if message.Kind != BusDocUpdate {
			return nil
		}
		updates, err := store.Load(ctx, "shared", "doc")
		if err != nil || len(updates) != 1 || string(updates[0]) != "a" {
			t.Errorf("bus received the update before the store commit: %q, %v", updates, err)
		}
		return nil
	}}
	left := newTestServer(t, Options{Bus: bus, Documents: store})
	right := newTestServer(t, Options{Bus: bus, Documents: store})
	writer, writerID, _ := newRoomPeer(t, left, helloFrame)
	reader, _, _ := newRoomPeer(t, right, helloFrame)
	writer.in <- joinFrame("shared", "")
	reader.in <- joinFrame("shared", "")
	writer.expect(t, replyAck)
	reader.expect(t, replyAck)
	writer.in <- `{"type":"doc-update","room":"shared","doc":"doc","update":"YQ=="}`
	if reply := reader.expect(t, replyDocUpdate); reply.Update != "YQ==" || reply.Origin != writerID {
		t.Errorf("wrong remote update: %+v", reply)
	}
	reader.in <- `{"type":"doc-sync","room":"shared","doc":"doc","step":1,"stateVector":""}`
	if reply := reader.expect(t, replyDocSync); reply.Update != "YQ==" {
		t.Errorf("wrong shared store sync: %+v", reply)
	}

	writer.in <- `{"type":"awareness","room":"shared","state":{"field":"name"}}`
	if reply := reader.expect(t, replyAwareness); reply.ClientID != writerID || string(reply.State) != `{"field":"name"}` {
		t.Errorf("wrong remote awareness: %+v", reply)
	}
	writer.in <- `{"type":"leave","id":"leave","room":"shared"}`
	writer.expect(t, replyAck)
	if reply := reader.expect(t, replyAwareness); reply.ClientID != writerID || !isNull(reply.State) {
		t.Errorf("wrong remote awareness removal: %+v", reply)
	}
}

func TestBusGapClosesSessionsAndResetsCursors(t *testing.T) {
	t.Parallel()
	bus := &testFanout{added: make(chan *testBusSubscription, 8)}
	server := newTestServer(t, Options{Bus: bus})
	var first *testBusSubscription
	select {
	case first = <-bus.added:
	case <-time.After(time.Second):
		t.Fatal("the server did not subscribe")
	}
	peer, _, _ := newRoomPeer(t, server, helloFrame)
	unjoined, _, _ := newRoomPeer(t, server, helloFrame)
	peer.in <- joinFrame("shared", "")
	before := peer.expect(t, replyAck)
	first.deliveries <- busDelivery{err: errors.New("the bus lost a message")}
	select {
	case err := <-peer.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("the server did not close the affected session")
	}
	unjoined.in <- `{"type":"ping","id":"unjoined"}`
	unjoined.expect(t, replyPong)
	select {
	case <-bus.added:
	case <-time.After(time.Second):
		t.Fatal("the server did not resubscribe")
	}
	peer, _, _ = newRoomPeer(t, server, helloFrame)
	peer.in <- joinFrame("shared", before.Cursor)
	if ack := peer.expect(t, replyAck); !ack.Reset || ack.Cursor == before.Cursor {
		t.Errorf("wrong acknowledgment after a gap: %+v", ack)
	}
}

func TestMemoryBusReportsGapsAndCopiesEvents(t *testing.T) {
	t.Parallel()
	bus := &MemoryBus{}
	slow, err := bus.Subscribe(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	fast, err := bus.Subscribe(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for range memoryBusSlots + 1 {
		event := BusMessage{Kind: BusFeed, Source: "test", Payload: json.RawMessage(`{"test":true}`)}
		if err := bus.Publish(t.Context(), event); err != nil {
			t.Fatal(err)
		}
		event.Payload[0] = 'X'
		got, err := fast.Next(t.Context())
		if err != nil || string(got.Payload) != `{"test":true}` {
			t.Fatalf("fast subscriber: %s, %v", got.Payload, err)
		}
	}
	if _, err := slow.Next(t.Context()); !errors.Is(err, errMemoryBusGap) {
		t.Errorf("slow subscriber needs a gap error: %v", err)
	}
	for range 2 {
		if err := fast.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := fast.Next(t.Context()); !errors.Is(err, io.EOF) {
		t.Errorf("closed subscriber needs EOF: %v", err)
	}
}

func TestBusFailureKeepsLocalWrite(t *testing.T) {
	t.Parallel()
	failure := errors.New("publish failed")
	report := make(chan error, 4)
	bus := &testFanout{verify: func(context.Context, BusMessage) error { return failure }}
	server := newTestServer(t, Options{
		Bus: bus, OnError: func(err error) { report <- err },
	})
	writer, _, _ := newRoomPeer(t, server, helloFrame)
	other, _, _ := newRoomPeer(t, server, helloFrame)
	for _, p := range []*roomTestPeer{writer, other} {
		p.in <- joinFrame("shared", "")
		p.expect(t, replyAck)
	}
	writer.in <- writeFrame("shared", "local", noteDoc)
	if ack, feed := writer.expect(t, replyAck), other.expect(t, replyFeed); ack.Cursor != feed.Cursor {
		t.Errorf("local write cursor %s differs from feed cursor %s", ack.Cursor, feed.Cursor)
	}
	select {
	case err := <-report:
		if !errors.Is(err, failure) {
			t.Errorf("wrong bus error: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("the server did not report the publish error")
	}
}
