package dovetail

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"
)

const (
	helloFrame = `{"type":"hello","versions":[1]}`
	noteDoc    = `{"data":{"type":"notes","id":"one"}}`
)

type roomTestPeer struct {
	in   chan string
	out  chan []byte
	done chan error
}

func (p *roomTestPeer) Read(ctx context.Context) ([]byte, error) {
	select {
	case frame := <-p.in:
		return []byte(frame), nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (p *roomTestPeer) Send(ctx context.Context, frame []byte) error {
	select {
	case p.out <- frame:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (*roomTestPeer) Close(context.Context, int, string) error { return nil }

func newRoomPeer(t *testing.T, server *Server, hello string) (*roomTestPeer, string, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	p := &roomTestPeer{in: make(chan string, 16), out: make(chan []byte, 16), done: make(chan error, 1)}
	go func() { p.done <- server.serveSession(ctx, p) }()
	p.in <- hello
	return p, p.expect(t, "welcome").Session, cancel
}

type roomTestReply struct {
	Type     replyKind       `json:"type"`
	Ref      string          `json:"ref"`
	Session  string          `json:"session"`
	Cursor   string          `json:"cursor"`
	Code     wireCode        `json:"code"`
	Reset    bool            `json:"reset"`
	Status   int             `json:"status"`
	Document *Document       `json:"document"`
	Ops      []JSONObject    `json:"ops"`
	Origin   string          `json:"origin"`
	ClientID string          `json:"clientId"`
	Step     int             `json:"step"`
	Update   string          `json:"update"`
	State    json.RawMessage `json:"state"`
}

func (p *roomTestPeer) expect(t *testing.T, kind replyKind) roomTestReply {
	t.Helper()
	select {
	case frame := <-p.out:
		var reply roomTestReply
		if err := json.Unmarshal(frame, &reply); err != nil || reply.Type != kind {
			t.Fatalf("want %s, got %s (%v)", kind, frame, err)
		}
		return reply
	case <-time.After(2 * time.Second):
		t.Fatalf("want %s, got no reply", kind)
		return roomTestReply{}
	}
}

func newTestServer(t *testing.T, options Options) *Server {
	t.Helper()
	server, err := New(options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			t.Error(err)
		}
	})
	return server
}

func joinFrame(room, since string) string {
	if since == "" {
		return fmt.Sprintf(`{"type":"join","id":"join","room":%q}`, room)
	}
	return fmt.Sprintf(`{"type":"join","id":"join","room":%q,"since":%q}`, room, since)
}

func writeFrame(room, id, document string) string {
	return fmt.Sprintf(`{"type":"write","id":%q,"room":%q,"op":{"op":"upsert","document":%s}}`, id, room, document)
}

func TestRoomAuthorizationAndWrites(t *testing.T) {
	t.Parallel()
	server := newTestServer(t, Options{
		Authorize: func(_ context.Context, _ *User, room string, action RoomAction) (bool, error) {
			return room != "private" && (room != "read-only" || action == RoomJoin), nil
		},
		HandleWrite: func(_ context.Context, write WriteRequest) (WriteResult, error) {
			if write.ID == "reject" {
				return WriteResult{Rejection: &Rejection{Status: 409, Errors: []JSONObject{{"detail": json.RawMessage(`"Conflict"`)}}}}, nil
			}
			if write.Room != "shared" || write.Op.Kind != StoreUpsert || write.SessionID == "" {
				t.Errorf("wrong host write: %+v", write)
			}
			return WriteResult{Document: &Document{Data: json.RawMessage(`{"type":"notes","id":"saved"}`)}}, nil
		},
	})
	writer, _, _ := newRoomPeer(t, server, helloFrame)
	reader, _, _ := newRoomPeer(t, server, helloFrame)

	writer.in <- joinFrame("private", "")
	if reply := writer.expect(t, "error"); reply.Code != "forbidden" || reply.Ref != "join" {
		t.Errorf("wrong refusal: %+v", reply)
	}
	writer.in <- `{"type":"leave","id":"leave","room":"private"}`
	if reply := writer.expect(t, "ack"); reply.Ref != "leave" || reply.Cursor != "" {
		t.Errorf("wrong leave reply: %+v", reply)
	}
	writer.in <- writeFrame("shared", "unjoined", noteDoc)
	if reply := writer.expect(t, "error"); reply.Code != "not-joined" {
		t.Errorf("wrong refusal: %+v", reply)
	}
	writer.in <- joinFrame("read-only", "")
	writer.expect(t, "ack")
	writer.in <- writeFrame("read-only", "refused", noteDoc)
	if reply := writer.expect(t, "error"); reply.Code != "forbidden" {
		t.Errorf("wrong refusal: %+v", reply)
	}

	reader.in <- joinFrame("shared", "")
	reader.expect(t, "ack")
	writer.in <- joinFrame("shared", "")
	writer.expect(t, "ack")
	writer.in <- writeFrame("shared", "reject", noteDoc)
	if reply := writer.expect(t, "reject"); reply.Ref != "reject" || reply.Status != 409 {
		t.Errorf("wrong rejection: %+v", reply)
	}
	writer.in <- writeFrame("shared", "save", noteDoc)
	ack := writer.expect(t, "ack")
	feed := reader.expect(t, "feed")
	if ack.Ref != "save" || ack.Cursor == "" || ack.Cursor != feed.Cursor || ack.Document == nil ||
		len(feed.Ops) != 1 || string(feed.Ops[0]["document"]) != string(mustTestJSON(t, ack.Document)) {
		t.Errorf("wrong write replies: %+v, %+v", ack, feed)
	}
	writer.in <- `{"type":"ping","id":"done"}`
	writer.expect(t, "pong")
}

func mustTestJSON(t *testing.T, value any) []byte {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestRoomReplayAndSnapshot(t *testing.T) {
	t.Parallel()
	server := newTestServer(t, Options{
		Snapshot: func(context.Context, string, *User) ([]Document, error) {
			return []Document{{Data: json.RawMessage(`{"type":"notes","id":"snapshot"}`)}}, nil
		},
	})
	peer, _, _ := newRoomPeer(t, server, helloFrame)
	peer.in <- joinFrame("shared", "")
	joined := peer.expect(t, "ack")
	if snapshot := peer.expect(t, "feed"); snapshot.Cursor != joined.Cursor || len(snapshot.Ops) != 1 {
		t.Errorf("wrong snapshot: %+v", snapshot)
	}
	peer.in <- writeFrame("shared", "one", noteDoc)
	first := peer.expect(t, "ack")
	peer.in <- writeFrame("shared", "two", noteDoc)
	second := peer.expect(t, "ack")

	rejoined, _, _ := newRoomPeer(t, server, helloFrame)
	rejoined.in <- joinFrame("shared", first.Cursor)
	if ack := rejoined.expect(t, "ack"); ack.Reset || ack.Cursor != second.Cursor {
		t.Errorf("wrong replay ack: %+v", ack)
	}
	if reply := rejoined.expect(t, "feed"); reply.Cursor != second.Cursor || len(reply.Ops) != 1 {
		t.Errorf("wrong replay: %+v", reply)
	}
	rejoined.in <- joinFrame("shared", "invalid")
	if ack := rejoined.expect(t, "ack"); !ack.Reset || ack.Cursor != second.Cursor {
		t.Errorf("wrong reset ack: %+v", ack)
	}
	if snapshot := rejoined.expect(t, "feed"); snapshot.Cursor != second.Cursor {
		t.Errorf("wrong reset snapshot: %+v", snapshot)
	}
}

type testDocumentStore struct {
	mu      sync.Mutex
	updates map[[2]string][][]byte
}

func (store *testDocumentStore) Append(_ context.Context, room, doc string, update []byte) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	key := [2]string{room, doc}
	store.updates[key] = append(store.updates[key], bytes.Clone(update))
	return nil
}

func (store *testDocumentStore) Load(_ context.Context, room, doc string) ([][]byte, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	return slices.Clone(store.updates[[2]string{room, doc}]), nil
}

func TestRoomDocumentsAndAwareness(t *testing.T) {
	t.Parallel()
	ended := make(chan SessionInfo, 2)
	server := newTestServer(t, Options{
		Documents: &testDocumentStore{updates: make(map[[2]string][][]byte)},
		ValidateUpdate: func(_ context.Context, update UpdateRequest) (bool, error) {
			return string(update.Update) != "reject", nil
		},
		OnSessionEnd: func(_ context.Context, info SessionInfo) error {
			ended <- info
			return nil
		},
	})
	writer, writerID, closeWriter := newRoomPeer(t, server, helloFrame)
	reader, _, _ := newRoomPeer(t, server, helloFrame)
	writer.in <- joinFrame("shared", "")
	reader.in <- joinFrame("shared", "")
	writer.expect(t, "ack")
	reader.expect(t, "ack")
	writer.in <- `{"type":"doc-update","room":"shared","doc":"a","update":"cmVqZWN0"}`
	if reply := writer.expect(t, "error"); reply.Code != invalidMessage {
		t.Errorf("wrong update refusal: %+v", reply)
	}
	writer.in <- `{"type":"doc-update","room":"shared","doc":"a","update":"YQ==","origin":"pretend"}`
	writer.in <- `{"type":"doc-sync","room":"shared","doc":"a","step":2,"update":"Yg=="}`
	for _, update := range []string{"YQ==", "Yg=="} {
		if reply := reader.expect(t, "doc-update"); reply.Origin != writerID || reply.Update != update {
			t.Errorf("wrong document relay: %+v", reply)
		}
	}
	for _, doc := range []string{"a", "empty"} {
		reader.in <- fmt.Sprintf(`{"type":"doc-sync","room":"shared","doc":%q,"step":1,"stateVector":""}`, doc)
		want := []string{""}
		if doc == "a" {
			want = []string{"YQ==", "Yg=="}
		}
		for _, update := range want {
			if reply := reader.expect(t, "doc-sync"); reply.Step != 2 || reply.Update != update {
				t.Errorf("wrong sync: %+v", reply)
			}
		}
	}
	sendAwareness := func() {
		writer.in <- `{"type":"awareness","room":"shared","clientId":"pretend","state":{"field":"name"}}`
		if reply := reader.expect(t, "awareness"); reply.ClientID != writerID || string(reply.State) != `{"field":"name"}` {
			t.Errorf("wrong awareness: %+v", reply)
		}
	}
	checkRemoval := func() {
		if reply := reader.expect(t, "awareness"); reply.ClientID != writerID || string(reply.State) != "null" {
			t.Errorf("wrong awareness removal: %+v", reply)
		}
	}
	sendAwareness()
	writer.in <- `{"type":"leave","id":"leave","room":"shared"}`
	writer.expect(t, "ack")
	checkRemoval()
	writer.in <- joinFrame("shared", "")
	writer.expect(t, "ack")
	sendAwareness()
	closeWriter()
	checkRemoval()
	select {
	case info := <-ended:
		if info.ID != writerID || len(info.Rooms) != 1 || info.Rooms[0] != "shared" {
			t.Errorf("wrong session end: %+v", info)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("session end hook did not run")
	}
}

func TestRoomHostFeedWaitsForSnapshot(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	resume := make(chan struct{})
	server := newTestServer(t, Options{
		Limits: Limits{FeedHistory: 1},
		Snapshot: func(ctx context.Context, _ string, _ *User) ([]Document, error) {
			select {
			case <-started:
			default:
				close(started)
			}
			select {
			case <-resume:
				return []Document{{Data: json.RawMessage(`{"type":"notes","id":"old"}`)}}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		},
	})
	peer, _, _ := newRoomPeer(t, server, helloFrame)
	other, _, _ := newRoomPeer(t, server, helloFrame)
	peer.in <- joinFrame("shared", "")
	joined := peer.expect(t, "ack")
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("the snapshot provider did not start")
	}

	published, err := server.Publish("shared", Document{Data: json.RawMessage(`{"type":"notes","id":"new"}`)})
	if err != nil {
		t.Fatal(err)
	}
	removed, err := server.Remove("shared", ResourceIdentifier{Type: "notes", ID: "old"})
	if err != nil {
		t.Fatal(err)
	}
	other.in <- `{"type":"ping","id":"outside"}`
	other.expect(t, "pong")
	close(resume)

	for _, want := range []struct{ cursor, op string }{
		{joined.Cursor, "upsert"}, {published, "upsert"}, {removed, "delete"},
	} {
		feed := peer.expect(t, "feed")
		if feed.Cursor != want.cursor || len(feed.Ops) != 1 || string(feed.Ops[0]["op"]) != fmt.Sprintf("%q", want.op) {
			t.Errorf("wrong feed: %+v, want %+v", feed, want)
		}
	}
	other.in <- joinFrame("shared", joined.Cursor)
	if ack := other.expect(t, "ack"); !ack.Reset || ack.Cursor != removed {
		t.Errorf("wrong reset after feed history expired: %+v", ack)
	}
	if snapshot := other.expect(t, "feed"); snapshot.Cursor != removed {
		t.Errorf("wrong snapshot after reset: %+v", snapshot)
	}
}
