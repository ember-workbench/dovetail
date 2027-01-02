package dovetail

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type testNotificationStore struct {
	mu   sync.Mutex
	rows map[string][]Notification
}

func (store *testNotificationStore) Add(_ context.Context, user string, n Notification) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.rows[user] = append(store.rows[user], n)
	return nil
}

func (store *testNotificationStore) Get(_ context.Context, user, id string) (*Notification, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	index := notificationIndex(store.rows[user], id)
	if index < 0 {
		return nil, nil
	}
	n := store.rows[user][index]
	return &n, nil
}

func (store *testNotificationStore) List(_ context.Context, user string, query NotificationQuery) (NotificationPage, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	items := store.rows[user]
	end := len(items)
	if query.Before != "" {
		end = max(0, notificationIndex(items, query.Before))
	}
	var page NotificationPage
	for index := end - 1; index >= 0; index-- {
		n := items[index]
		if !notificationMatches(n, query.Filter) {
			continue
		}
		if len(page.Data) == query.Limit {
			page.Next = page.Data[len(page.Data)-1].ID
			break
		}
		page.Data = append(page.Data, n)
	}
	return page, nil
}

func (store *testNotificationStore) Update(_ context.Context, user, id string, changes NotificationChanges) (*Notification, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	index := notificationIndex(store.rows[user], id)
	if index < 0 {
		return nil, nil
	}
	n := &store.rows[user][index]
	for field, at := range changes {
		switch field {
		case NotificationReadAt:
			n.ReadAt = at
		case NotificationSeenAt:
			n.SeenAt = at
		case NotificationArchivedAt:
			n.ArchivedAt = at
		}
	}
	copy := *n
	return &copy, nil
}

func (store *testNotificationStore) MarkAllRead(_ context.Context, user string, at time.Time) ([]Notification, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	var changed []Notification
	for index, n := range store.rows[user] {
		if notificationMatches(n, NotificationUnread) {
			n.ReadAt = &at
			store.rows[user][index] = n
			changed = append(changed, n)
		}
	}
	return changed, nil
}

func (store *testNotificationStore) UnreadCount(_ context.Context, user string) (int, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	count := 0
	for _, n := range store.rows[user] {
		if notificationMatches(n, NotificationUnread) {
			count++
		}
	}
	return count, nil
}

func notificationIndex(items []Notification, id string) int {
	return slices.IndexFunc(items, func(n Notification) bool { return n.ID == id })
}

func notificationMatches(n Notification, filter NotificationFilter) bool {
	switch filter {
	case NotificationAll:
		return n.ArchivedAt == nil
	case NotificationUnread:
		return n.ArchivedAt == nil && n.ReadAt == nil
	case NotificationArchived:
		return n.ArchivedAt != nil
	}
	return false
}

const (
	aliceID    = "alice"
	bobID      = "bob"
	aliceToken = "token-alice"
	bobToken   = "token-bob"
	aliceRoom  = userRoomPrefix + aliceID
	bobRoom    = userRoomPrefix + bobID
	aliceHello = `{"type":"hello","versions":[1],"token":"` + aliceToken + `"}`
	bobHello   = `{"type":"hello","versions":[1],"token":"` + bobToken + `"}`
)

func testNotification(id string) Notification {
	return Notification{
		ID: id, Verb: "commented",
		Actor:     ResourceIdentifier{Type: "user", ID: bobID},
		Target:    ResourceIdentifier{Type: "notes", ID: "one"},
		CreatedAt: time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC),
	}
}

func notificationTestServer(t *testing.T) (*Server, *testNotificationStore) {
	t.Helper()
	store := &testNotificationStore{rows: make(map[string][]Notification)}
	return newTestServer(t, Options{
		Notifications: store,
		Authenticate: func(_ context.Context, token string) (*User, error) {
			switch token {
			case aliceToken:
				return &User{ID: aliceID}, nil
			case bobToken:
				return &User{ID: bobID}, nil
			}
			return nil, nil
		},
	}), store
}

type notificationTestResource struct {
	Type          string     `json:"type"`
	ID            string     `json:"id"`
	Attributes    JSONObject `json:"attributes"`
	Relationships map[string]struct {
		Data ResourceIdentifier `json:"data"`
	} `json:"relationships"`
}

type notificationTestResponse struct {
	Data []notificationTestResource `json:"data"`
	Meta struct {
		Next    *string `json:"next"`
		Unread  int     `json:"unread"`
		Updated int     `json:"updated"`
	} `json:"meta"`
}

func notificationRequest(t *testing.T, server *Server, method, path, token string, status int) notificationTestResponse {
	t.Helper()
	mux := http.NewServeMux()
	mux.Handle("/dovetail/", http.StripPrefix("/dovetail", server))
	req := httptest.NewRequestWithContext(t.Context(), method, "/dovetail"+path, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, req)
	if response.Code != status || response.Header().Get("Content-Type") != "application/vnd.api+json" {
		t.Fatalf("%s %s: got %d and %q, want %d and JSON:API: %s", method, path, response.Code, response.Header().Get("Content-Type"), status, response.Body)
	}
	if token != "" && strings.Contains(response.Body.String(), token) {
		t.Fatal("the response contains the bearer token")
	}
	var body notificationTestResponse
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body
}

func checkNotificationIDs(t *testing.T, page notificationTestResponse, ids ...string) {
	t.Helper()
	if page.Data == nil || len(page.Data) != len(ids) {
		t.Fatalf("got %+v, want IDs %v", page.Data, ids)
	}
	for index, n := range page.Data {
		if n.Type != notificationType || n.ID != ids[index] {
			t.Errorf("got %s/%s, want notification/%s", n.Type, n.ID, ids[index])
		}
	}
}

func TestNotificationHTTP(t *testing.T) {
	t.Parallel()
	server, store := notificationTestServer(t)
	for _, id := range []string{"old", "middle", "new"} {
		if err := store.Add(t.Context(), aliceID, testNotification(id)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Add(t.Context(), bobID, testNotification("bob-only")); err != nil {
		t.Fatal(err)
	}
	archived := testNotification("archived")
	archived.ArchivedAt = &archived.CreatedAt
	if err := store.Add(t.Context(), aliceID, archived); err != nil {
		t.Fatal(err)
	}

	notificationRequest(t, server, http.MethodGet, "/notifications", "wrong-token", http.StatusUnauthorized)
	notificationRequest(t, server, http.MethodPost, "/notifications/read-all", "", http.StatusUnauthorized)
	notificationRequest(t, server, http.MethodGet, "/notifications?filter=other", aliceToken, http.StatusBadRequest)
	first := notificationRequest(t, server, http.MethodGet, "/notifications?filter=unread&limit=2", aliceToken, http.StatusOK)
	checkNotificationIDs(t, first, "new", "middle")
	if first.Meta.Next == nil || *first.Meta.Next != "middle" || first.Meta.Unread != 3 {
		t.Fatalf("wrong first page metadata: %+v", first.Meta)
	}
	at := archived.CreatedAt
	if _, err := store.Update(t.Context(), aliceID, "middle", NotificationChanges{NotificationReadAt: &at}); err != nil {
		t.Fatal(err)
	}
	second := notificationRequest(t, server, http.MethodGet, "/notifications?filter=unread&limit=2&before="+*first.Meta.Next, aliceToken, http.StatusOK)
	checkNotificationIDs(t, second, "old")
	if second.Meta.Next != nil || second.Meta.Unread != 2 {
		t.Errorf("wrong second page metadata: %+v", second.Meta)
	}
	checkNotificationIDs(t, notificationRequest(t, server, http.MethodGet, "/notifications?filter=archived", aliceToken, http.StatusOK), "archived")

	alice, _, _ := newRoomPeer(t, server, aliceHello)
	alice.in <- joinFrame(aliceRoom, "")
	alice.expect(t, replyAck)
	readAll := notificationRequest(t, server, http.MethodPost, "/notifications/read-all?user=bob", aliceToken, http.StatusOK)
	if readAll.Meta.Updated != 2 {
		t.Fatalf("updated %d notifications, want 2", readAll.Meta.Updated)
	}
	for count := 0; count < 2; {
		feed := alice.expect(t, replyFeed)
		count += len(feed.Ops)
		for _, op := range feed.Ops {
			n := notificationFromDocument(t, op["document"], "")
			if value := n.Attributes["readAt"]; len(value) == 0 || isNull(value) {
				t.Error("the read-all feed has an unread notification")
			}
		}
	}

	unread := notificationRequest(t, server, http.MethodGet, "/notifications?filter=unread", aliceToken, http.StatusOK)
	checkNotificationIDs(t, unread)
	if unread.Meta.Unread != 0 || unread.Meta.Next != nil {
		t.Errorf("wrong empty page metadata: %+v", unread.Meta)
	}
	bob := notificationRequest(t, server, http.MethodGet, "/notifications", bobToken, http.StatusOK)
	checkNotificationIDs(t, bob, "bob-only")
	if bob.Meta.Unread != 1 {
		t.Errorf("wrong Bob unread count: %d", bob.Meta.Unread)
	}
}

func notificationFromDocument(t *testing.T, raw json.RawMessage, wantID string) notificationTestResource {
	t.Helper()
	var doc struct {
		Data notificationTestResource `json:"data"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	n := doc.Data
	if n.Type != notificationType || (wantID != "" && n.ID != wantID) || string(n.Attributes["verb"]) != `"commented"` ||
		n.Relationships["actor"].Data != (ResourceIdentifier{Type: "user", ID: bobID}) {
		t.Errorf("wrong notification: %s", raw)
	}
	return n
}

func TestPrivateNotificationWrites(t *testing.T) {
	t.Parallel()
	server, store := notificationTestServer(t)
	if err := store.Add(t.Context(), aliceID, testNotification("one")); err != nil {
		t.Fatal(err)
	}
	alice, _, _ := newRoomPeer(t, server, aliceHello)
	otherAlice, _, _ := newRoomPeer(t, server, aliceHello)
	bob, _, _ := newRoomPeer(t, server, bobHello)

	bob.in <- joinFrame(aliceRoom, "")
	if refused := bob.expect(t, replyError); refused.Code != forbidden {
		t.Errorf("wrong private room refusal: %+v", refused)
	}
	bob.in <- joinFrame(bobRoom, "")
	bob.expect(t, replyAck)
	bob.in <- writeFrame(bobRoom, "other", `{"data":{"type":"notification","id":"one"}}`)
	if reply := bob.expect(t, replyReject); reply.Status != http.StatusNotFound {
		t.Errorf("wrong private write refusal: %+v", reply)
	}

	for _, peer := range []*roomTestPeer{alice, otherAlice} {
		peer.in <- joinFrame(aliceRoom, "")
		peer.expect(t, replyAck)
	}
	const firstTime = `"2027-01-02T13:00:00Z"`
	alice.in <- writeFrame(aliceRoom, "change", `{"data":{"type":"notification","id":"one","attributes":{"readAt":`+firstTime+`,"seenAt":`+firstTime+`,"archivedAt":`+firstTime+`,"verb":"changed","ReadAt":"2027-01-02T12:00:00Z"}}}`)
	ack := alice.expect(t, replyAck)
	checkChangedNotification(t, mustTestJSON(t, ack.Document), firstTime)
	feed := otherAlice.expect(t, replyFeed)
	if feed.Cursor != ack.Cursor || len(feed.Ops) != 1 {
		t.Fatalf("wrong private feed: %+v", feed)
	}
	checkChangedNotification(t, feed.Ops[0]["document"], firstTime)

	alice.in <- writeFrame(aliceRoom, "stale", `{"data":{"type":"notification","id":"one","attributes":{"readAt":"2027-01-02T12:00:00Z","seenAt":null,"archivedAt":null}}}`)
	checkChangedNotification(t, mustTestJSON(t, alice.expect(t, replyAck).Document), firstTime)
	bob.in <- `{"type":"ping","id":"bob"}`
	bob.expect(t, replyPong)
}

func checkChangedNotification(t *testing.T, raw json.RawMessage, at string) {
	t.Helper()
	n := notificationFromDocument(t, raw, "one")
	for _, name := range []string{"readAt", "seenAt", "archivedAt"} {
		if string(n.Attributes[name]) != at {
			t.Errorf("%s = %s, want %s", name, n.Attributes[name], at)
		}
	}
}

func TestHostNotifications(t *testing.T) {
	t.Parallel()
	server, store := notificationTestServer(t)
	alice, _, _ := newRoomPeer(t, server, aliceHello)
	bob, _, _ := newRoomPeer(t, server, bobHello)
	alice.in <- joinFrame(aliceRoom, "")
	alice.expect(t, replyAck)
	bob.in <- joinFrame(bobRoom, "")
	bob.expect(t, replyAck)

	payload := testNotification("")
	payload.Attributes = JSONObject{
		"verb": json.RawMessage(`"ignored"`), "category": json.RawMessage(`"comments"`),
	}
	payload.ReadAt = &payload.CreatedAt
	n, err := server.Notify(t.Context(), aliceID, payload)
	if err != nil || n.ID == "" || n.CreatedAt.Equal(payload.CreatedAt) || n.ReadAt != nil {
		t.Fatalf("notify returned %+v, %v", n, err)
	}
	checkFeed := func(field string, set bool) {
		t.Helper()
		feed := alice.expect(t, replyFeed)
		if len(feed.Ops) != 1 {
			t.Fatalf("wrong private feed: %+v", feed)
		}
		resource := notificationFromDocument(t, feed.Ops[0]["document"], n.ID)
		if raw := resource.Attributes[field]; len(raw) == 0 || set == isNull(raw) {
			t.Errorf("wrong %s in private feed: %s", field, raw)
		}
		if string(resource.Attributes["category"]) != `"comments"` {
			t.Errorf("extra attributes did not reach the recipient: %+v", resource.Attributes)
		}
	}
	checkFeed("readAt", false)
	bob.in <- `{"type":"ping","id":"bob"}`
	bob.expect(t, replyPong)

	if changed, err := server.MarkRead(t.Context(), bobID, n.ID); err != nil || changed != nil {
		t.Fatalf("mark read for another user returned %+v, %v", changed, err)
	}
	if changed, err := server.MarkRead(t.Context(), aliceID, n.ID); err != nil || changed == nil || changed.ReadAt == nil {
		t.Fatalf("mark read returned %+v, %v", changed, err)
	}
	checkFeed("readAt", true)
	if changed, err := server.Archive(t.Context(), aliceID, n.ID); err != nil || changed == nil || changed.ArchivedAt == nil {
		t.Fatalf("archive returned %+v, %v", changed, err)
	}
	checkFeed("archivedAt", true)

	invalid := testNotification("invalid")
	invalid.Verb = ""
	if _, err := server.Notify(t.Context(), aliceID, invalid); err == nil {
		t.Error("the store accepted a notification with an empty verb")
	}
	if stored, err := store.Get(t.Context(), aliceID, invalid.ID); err != nil || stored != nil {
		t.Errorf("invalid notification reached the store: %+v, %v", stored, err)
	}
}
