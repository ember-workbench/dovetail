package dovetail

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
)

func TestMemoryStoreDefaults(t *testing.T) {
	t.Parallel()
	server := newTestServer(t, Options{
		Authenticate: func(_ context.Context, token string) (*User, error) {
			if token == aliceToken {
				return &User{ID: aliceID}, nil
			}
			return nil, nil
		},
	})
	owner, _, _ := newRoomPeer(t, server, aliceHello)
	owner.in <- joinFrame(aliceRoom, "")
	owner.expect(t, replyAck)
	if _, err := server.Notify(t.Context(), aliceID, testNotification("default")); err != nil {
		t.Fatalf("notify with the default store: %v", err)
	}
	owner.expect(t, replyFeed)
	checkNotificationIDs(t, notificationRequest(t, server, http.MethodGet, "/notifications", aliceToken, http.StatusOK), "default")

	owner.in <- `{"type":"doc-update","room":"user:alice","doc":"memory","update":"YQ=="}`
	owner.in <- `{"type":"doc-sync","room":"user:alice","doc":"memory","step":1,"stateVector":""}`
	if reply := owner.expect(t, replyDocSync); reply.Update != "YQ==" {
		t.Errorf("default document store returned %q", reply.Update)
	}
}

func TestMemoryStoresCopyValues(t *testing.T) {
	t.Parallel()
	server := newTestServer(t, Options{})
	store := server.options.Documents
	if store == nil || server.options.Notifications == nil {
		t.Fatal("New did not provide memory stores")
	}

	update := []byte("first")
	if err := store.Append(t.Context(), "room", "doc", update); err != nil {
		t.Fatal(err)
	}
	update[0] = 'X'
	first, err := store.Load(t.Context(), "room", "doc")
	if err != nil || len(first) != 1 || string(first[0]) != "first" {
		t.Fatalf("first load: %q, %v", first, err)
	}
	first[0][0] = 'Y'
	if second, err := store.Load(t.Context(), "room", "doc"); err != nil || string(second[0]) != "first" {
		t.Fatalf("second load: %q, %v", second, err)
	}

	n := testNotification("copy")
	n.Attributes = JSONObject{"extra": json.RawMessage(`"a"`)}
	storeNotifications := server.options.Notifications
	if err := storeNotifications.Add(t.Context(), aliceID, n); err != nil {
		t.Fatal(err)
	}
	n.Attributes["extra"][1] = 'b'
	got, err := storeNotifications.Get(t.Context(), aliceID, n.ID)
	if err != nil || got == nil || string(got.Attributes["extra"]) != `"a"` {
		t.Fatalf("notification: %+v, %v", got, err)
	}
	got.Attributes["extra"][1] = 'c'
	page, err := storeNotifications.List(t.Context(), aliceID, NotificationQuery{})
	if err != nil || len(page.Data) != 1 || string(page.Data[0].Attributes["extra"]) != `"a"` {
		t.Fatalf("page: %+v, %v", page, err)
	}
	foreign, err := storeNotifications.Get(t.Context(), bobID, n.ID)
	if err != nil || foreign != nil {
		t.Fatalf("another user's notification: %+v, %v", foreign, err)
	}
}
