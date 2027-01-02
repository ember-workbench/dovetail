package dovetail

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type feedEntry struct {
	sequence uint64
	op       json.RawMessage
}

type awarenessEntry struct {
	timer *time.Timer
}

type pendingRoomFrames struct {
	frames [][]byte
	bytes  int
}

func (held *pendingRoomFrames) add(raw []byte, member *session) {
	if len(held.frames) == outputSlots || int64(held.bytes)+int64(len(raw)) > 4*int64(member.server.limits.MaxMessageBytes) {
		member.output.cancel(errOutputFull)
		return
	}
	held.frames = append(held.frames, raw)
	held.bytes += len(raw)
}

// The server's room mutex protects membership, history, awareness and frame order.
type room struct {
	name            string
	tag             string
	members         map[*session]*pendingRoomFrames
	sessions        map[string]*session
	awareness       map[*session]*awarenessEntry
	remoteAwareness map[string]*time.Timer
	history         []feedEntry
	sequence        uint64
	floor           uint64
	bytes           int
	idle            *time.Timer
	docMu           sync.Mutex
}

func (server *Server) room(name string) *room {
	if current := server.rooms[name]; current != nil {
		return current
	}
	current := &room{
		name: name, members: make(map[*session]*pendingRoomFrames),
		sessions:        make(map[string]*session),
		awareness:       make(map[*session]*awarenessEntry),
		remoteAwareness: make(map[string]*time.Timer),
	}
	server.beginRoomHistory(current)
	server.rooms[name] = current
	return current
}

func cursor(sequence uint64) string {
	return "c" + strconv.FormatUint(sequence, 10)
}

func (server *Server) longestCursor() string {
	at := cursor(^uint64(0))
	if server.bus != nil {
		at += "." + server.bus.source + strconv.FormatUint(^uint64(0), 36)
	}
	return at
}

func (server *Server) nextSequence() uint64 {
	server.lastSequence = max(uint64(time.Now().UnixMicro()), server.lastSequence+1)
	return server.lastSequence
}

func (server *Server) beginRoomHistory(r *room) {
	r.sequence = server.nextSequence()
	r.floor = r.sequence
	if server.bus != nil {
		r.tag = "." + server.bus.source + strconv.FormatUint(r.sequence, 36)
	}
}

func (r *room) cursorAt(sequence uint64) string {
	return cursor(sequence) + r.tag
}

func (r *room) replay(since string) ([]feedEntry, bool) {
	raw, found := strings.CutSuffix(since, r.tag)
	if !found || !strings.HasPrefix(raw, "c") {
		return nil, false
	}
	sequence, err := strconv.ParseUint(raw[1:], 10, 64)
	if err != nil || sequence > r.sequence || sequence < r.floor {
		return nil, false
	}
	if sequence == r.floor {
		return slices.Clone(r.history), true
	}
	start := sort.Search(len(r.history), func(index int) bool {
		return r.history[index].sequence >= sequence
	})
	if start == len(r.history) || r.history[start].sequence != sequence {
		return nil, false
	}
	return slices.Clone(r.history[start+1:]), true
}

func (server *Server) appendFeed(r *room, ops []json.RawMessage) string {
	for _, op := range ops {
		r.sequence = server.nextSequence()
		r.history = append(r.history, feedEntry{sequence: r.sequence, op: op})
		r.bytes += len(op)
	}
	for len(r.history) > server.limits.FeedHistory || r.bytes > server.limits.FeedHistoryBytes {
		old := r.history[0]
		r.floor = old.sequence
		r.bytes -= len(old.op)
		r.history[0] = feedEntry{}
		r.history = r.history[1:]
	}
	server.expireIdle(r)
	return r.cursorAt(r.sequence)
}

func (server *Server) expireIdle(r *room) {
	if r.idle != nil {
		r.idle.Stop()
		r.idle = nil
	}
	if len(r.members) != 0 {
		return
	}
	if len(r.history) == 0 || server.stopped.Load() {
		server.forgetRoom(r)
		return
	}
	var timer *time.Timer
	timer = time.AfterFunc(server.limits.RoomIdleTimeout, func() {
		server.roomMu.Lock()
		defer server.roomMu.Unlock()
		if r.idle == timer && server.rooms[r.name] == r {
			server.forgetRoom(r)
		}
	})
	r.idle = timer
}

func (server *Server) forgetRoom(r *room) {
	for id, timer := range r.remoteAwareness {
		timer.Stop()
		delete(r.remoteAwareness, id)
	}
	delete(server.rooms, r.name)
}

func (r *room) relay(raw []byte, except *session) {
	for member := range r.members {
		if member == except {
			continue
		}
		r.deliver(member, raw)
	}
}

func (r *room) deliver(member *session, raw []byte) {
	if held := r.members[member]; held != nil {
		held.add(raw, member)
		return
	}
	// A full queue closes this member without delaying the other members.
	_ = member.enqueue(outgoingFrame{raw: raw})
}

func isUserRoom(name string) bool {
	return strings.HasPrefix(name, userRoomPrefix) && len(name) > len(userRoomPrefix)
}

func (s *session) allows(ctx context.Context, room string, action RoomAction) (bool, error) {
	if isUserRoom(room) && (s.user == nil || room != userRoomPrefix+s.user.ID) {
		return false, nil
	}
	if hook := s.server.options.Authorize; hook != nil {
		return hook(ctx, s.user, room, action)
	}
	return true, nil
}

func (s *session) roomError(ctx context.Context, err error, ref string) error {
	s.report(err)
	return s.sendError(ctx, internalError, ref, "The room operation failed.")
}

func (s *session) checkWrite(ctx context.Context, name, ref string) (bool, error) {
	if s.rooms[name] == nil {
		return false, s.sendError(ctx, notJoined, ref, "Join the room first.")
	}
	allowed, err := s.allows(ctx, name, RoomWrite)
	if err != nil {
		return false, s.roomError(ctx, fmt.Errorf("authorize write: %w", err), ref)
	}
	if !allowed {
		return false, s.sendError(ctx, forbidden, ref, "You cannot write to this room.")
	}
	return true, nil
}

func (s *session) join(ctx context.Context, frame clientFrame) error {
	name := frame.text("room")
	if s.rooms[name] == nil && len(s.rooms) >= s.server.limits.MaxRooms {
		return s.sendError(ctx, rateLimited, frame.id, "The connection reached the room limit.")
	}
	allowed, err := s.allows(ctx, name, RoomJoin)
	if err != nil {
		return s.roomError(ctx, fmt.Errorf("authorize join: %w", err), frame.id)
	}
	if !allowed {
		return s.sendError(ctx, forbidden, frame.id, "You cannot join this room.")
	}

	r, ack, replay := s.startJoin(name, frame)
	if r == nil {
		return errBusGap
	}
	if err := s.send(ctx, ack); err != nil {
		return err
	}
	if frame.text("since") == "" || ack.Reset {
		err = s.sendSnapshot(ctx, r, ack.Cursor)
	} else {
		err = s.sendReplay(ctx, r.name, ack.Cursor, replay)
	}
	if err != nil {
		return err
	}
	return s.finishJoin(r)
}

func (s *session) startJoin(name string, frame clientFrame) (*room, sessionMessage, []feedEntry) {
	server := s.server
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	if server.bus != nil && !server.bus.available {
		return nil, sessionMessage{}, nil
	}
	r := server.room(name)
	s.rooms[name] = r
	r.members[s] = &pendingRoomFrames{}
	r.sessions[s.id] = s
	server.expireIdle(r)
	since := frame.text("since")
	replay, available := r.replay(since)
	ack := sessionMessage{Type: replyAck, Ref: frame.id, Cursor: r.cursorAt(r.sequence), Reset: since != "" && !available}
	return r, ack, replay
}

func (s *session) finishJoin(r *room) error {
	s.server.roomMu.Lock()
	defer s.server.roomMu.Unlock()
	for _, raw := range r.members[s].frames {
		if err := s.enqueue(outgoingFrame{raw: raw}); err != nil {
			return err
		}
	}
	r.members[s] = nil
	return nil
}

func (s *session) sendSnapshot(ctx context.Context, r *room, at string) error {
	hook := s.server.options.Snapshot
	if hook == nil {
		return nil
	}
	documents, err := hook(ctx, r.name, s.user)
	if err != nil {
		s.report(fmt.Errorf("snapshot: %w", err))
		return nil
	}
	for _, document := range documents {
		raw, err := s.server.encodeOp(r.name, StoreOp{Kind: StoreUpsert, Document: &document})
		if err != nil {
			s.report(fmt.Errorf("snapshot: %w", err))
			continue
		}
		if err := s.send(ctx, feedMessage(r.name, at, []json.RawMessage{raw})); err != nil {
			return err
		}
	}
	return nil
}

func (s *session) sendReplay(ctx context.Context, name, at string, entries []feedEntry) error {
	var tag string
	if offset := strings.IndexByte(at, '.'); offset >= 0 {
		tag = at[offset:]
	}
	for _, entry := range entries {
		if err := s.send(ctx, feedMessage(name, cursor(entry.sequence)+tag, []json.RawMessage{entry.op})); err != nil {
			return err
		}
	}
	return nil
}

func (s *session) leave(name string) {
	server := s.server
	server.roomMu.Lock()
	defer server.roomMu.Unlock()
	r := s.rooms[name]
	if r == nil {
		return
	}
	server.clearAwareness(r, s)
	delete(r.members, s)
	delete(r.sessions, s.id)
	delete(s.rooms, name)
	server.expireIdle(r)
}

func (s *session) leaveAll() []string {
	names := make([]string, 0, len(s.rooms))
	for name := range s.rooms {
		names = append(names, name)
		s.leave(name)
	}
	slices.Sort(names)
	return names
}

var errStopped = errors.New("the server is shut down")
