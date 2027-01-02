package dovetail

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

const helloSignalFrame = `{"type":"hello","versions":[1,2],"token":"sender"}`

func TestSignalDelivery(t *testing.T) {
	t.Parallel()
	for _, remote := range []bool{false, true} {
		t.Run(fmt.Sprintf("remote=%t", remote), func(t *testing.T) {
			t.Parallel()
			var bus Bus
			if remote {
				bus = &MemoryBus{}
			}
			options := Options{
				Signals: true,
				Bus:     bus,
				Authenticate: func(_ context.Context, token string) (*User, error) {
					return &User{ID: token}, nil
				},
			}
			first := newTestServer(t, options)
			second := first
			if remote {
				second = newTestServer(t, options)
			}
			sender, senderID, _ := newRoomPeer(t, first, helloSignalFrame)
			target, targetID, _ := newRoomPeer(t, second, strings.Replace(helloSignalFrame, "sender", "target", 1))
			other, _, _ := newRoomPeer(t, second, strings.Replace(helloSignalFrame, "sender", "other", 1))
			for _, peer := range []*roomTestPeer{sender, target, other} {
				peer.in <- joinFrame("shared", "")
				peer.expect(t, replyAck)
			}

			sender.in <- fmt.Sprintf(`{"type":"signal","id":"g1","room":"shared","to":%q,"from":"spoof","user":{"id":"spoof"},"data":{"n":1}}`, targetID)
			select {
			case raw := <-target.out:
				var frame struct {
					Type string          `json:"type"`
					Room string          `json:"room"`
					From string          `json:"from"`
					To   string          `json:"to"`
					ID   string          `json:"id"`
					User *User           `json:"user"`
					Data json.RawMessage `json:"data"`
				}
				err := json.Unmarshal(raw, &frame)
				if err != nil || frame.Type != "signal" || frame.Room != "shared" || frame.From != senderID ||
					frame.To != "" || frame.ID != "" || frame.User == nil || frame.User.ID != "sender" || string(frame.Data) != `{"n":1}` {
					t.Fatalf("wrong signal %s (%v)", raw, err)
				}
			case raw := <-sender.out:
				t.Fatalf("sender got a reply to a valid signal: %s", raw)
			case <-other.out:
				t.Fatal("unrelated peer received the targeted signal")
			case <-time.After(2 * time.Second):
				t.Fatal("target did not receive the signal")
			}
			for _, peer := range []*roomTestPeer{sender, other} {
				peer.in <- `{"type":"ping","id":"p1"}`
				peer.expect(t, replyPong)
			}
		})
	}
}

func TestSignalRefusalsAndSilentDrops(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		room   string
		join   bool
		hello  string
		target string
		code   wireCode
	}{
		{name: "not joined", room: "forbidden", hello: helloSignalFrame, target: "missing", code: notJoined},
		{name: "forbidden", room: "forbidden", join: true, hello: helloSignalFrame, target: "missing", code: forbidden},
		{name: "version one sender", room: "shared", join: true, hello: helloFrame, target: "missing", code: invalidMessage},
		{name: "version one target", room: "shared", join: true, hello: helloSignalFrame, target: "v1"},
		{name: "target in other room", room: "other", join: true, hello: helloSignalFrame, target: "v2"},
		{name: "missing target", room: "shared", join: true, hello: helloSignalFrame, target: "missing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := newTestServer(t, Options{
				Signals: true,
				AuthorizeSignal: func(_ context.Context, _ *User, room string) (bool, error) {
					return room != "forbidden", nil
				},
			})
			targetHello := helloFrame
			if tc.target == "v2" {
				targetHello = helloSignalFrame
			}
			target, targetID, _ := newRoomPeer(t, server, targetHello)
			target.in <- joinFrame("shared", "")
			target.expect(t, replyAck)
			sender, _, _ := newRoomPeer(t, server, tc.hello)
			if tc.join {
				sender.in <- joinFrame(tc.room, "")
				sender.expect(t, replyAck)
			}
			to := "missing"
			if tc.target != "missing" {
				to = targetID
			}
			sender.in <- fmt.Sprintf(`{"type":"signal","id":"g","room":%q,"to":%q,"data":{}}`, tc.room, to)
			if tc.code != "" {
				if got := sender.expect(t, replyError); got.Ref != "g" || got.Code != tc.code {
					t.Errorf("wrong signal refusal %+v", got)
				}
			}
			for _, peer := range []*roomTestPeer{sender, target} {
				peer.in <- `{"type":"ping","id":"p1"}`
				peer.expect(t, replyPong)
			}
		})
	}
}

func TestSignalSizeAndBurst(t *testing.T) {
	t.Parallel()
	server := newTestServer(t, Options{
		Signals: true,
		Limits:  Limits{MaxSignalBytes: 9, MaxSignalsPerSecond: 1, SignalBurst: 2},
		AuthorizeSignal: func(_ context.Context, _ *User, _ string) (bool, error) {
			return true, nil
		},
	})
	peer, _, _ := newRoomPeer(t, server, helloSignalFrame)
	peer.in <- joinFrame("shared", "")
	peer.expect(t, replyAck)
	peer.in <- `{"type":"signal","id":"size","room":"shared","to":"missing","data":{"n":"é"}}`
	if got := peer.expect(t, replyError); got.Ref != "size" || got.Code != tooLarge {
		t.Errorf("wrong signal size error %+v", got)
	}
	peer.in <- `{"type":"signal","id":"one","room":"shared","to":"missing","data":{ "n": "\u003c" }}`
	peer.in <- `{"type":"signal","id":"two","room":"shared","to":"missing","data":{}}`
	peer.in <- `{"type":"signal","id":"three","room":"shared","to":"missing","data":{}}`
	if got := peer.expect(t, replyError); got.Ref != "three" || got.Code != rateLimited {
		t.Errorf("wrong signal burst error %+v", got)
	}
}
