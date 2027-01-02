package dovetail

import (
	"context"
	"fmt"
	"slices"
	"strings"
)

func (s *session) hello(ctx context.Context, frame clientFrame) (sessionClose, error) {
	if !s.machine.Is(string(sessionAwaitHello)) {
		return sessionClose{}, s.sendError(ctx, invalidMessage, "", "Send hello once.")
	}
	version := negotiate(frame.versions, s.server.options.Signals)
	if version == 0 {
		return closeUnsupported, s.sendError(ctx, unsupportedVersion, "", "No common protocol version.")
	}
	user, accepted := s.server.authenticate(ctx, frame.token)
	if !accepted {
		return closeUnauthorized, s.sendError(ctx, unauthorized, "", "The token is not valid.")
	}

	ice := s.iceServers(ctx, version, user)
	if err := s.machine.Event(ctx, string(sessionAccepted)); err != nil {
		return sessionClose{}, fmt.Errorf("activate session: %w", err)
	}
	s.user = user
	s.version = version
	return sessionClose{}, s.send(ctx, sessionMessage{
		Type:       replyWelcome,
		Version:    version,
		Session:    s.id,
		User:       user,
		ICEServers: ice,
	})
}

func negotiate(versions []float64, signals bool) int {
	if signals && slices.Contains(versions, signalProtocolVersion) {
		return signalProtocolVersion
	}
	if slices.Contains(versions, baseProtocolVersion) {
		return baseProtocolVersion
	}
	return 0
}

func (server *Server) authenticate(ctx context.Context, token string) (*User, bool) {
	auth := server.options.Authenticate
	if auth == nil {
		return nil, true
	}
	if strings.TrimSpace(token) == "" {
		if !server.options.AllowAnonymous {
			return nil, false
		}
		token = ""
	}
	user, err := auth(ctx, token)
	if err != nil {
		server.report(fmt.Errorf("authenticate: %w", err))
		return nil, false
	}
	if user == nil {
		return nil, false
	}
	copy := *user
	return &copy, true
}

func (s *session) iceServers(ctx context.Context, version int, user *User) []ICEServer {
	hook := s.server.options.ICEServers
	if version != signalProtocolVersion || hook == nil {
		return nil
	}
	servers, err := hook(ctx, user)
	if err != nil {
		s.report(fmt.Errorf("ICE configuration: %w", err))
		return nil
	}
	return servers
}
