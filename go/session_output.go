package dovetail

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
)

const outputSlots = 128

var errOutputFull = errors.New("session output queue is full")

type outgoingFrame struct {
	raw  []byte
	done chan error
}

type sessionOutput struct {
	queue  chan outgoingFrame
	bytes  atomic.Int64
	cancel context.CancelCauseFunc
}

func (s *session) enqueue(frame outgoingFrame) error {
	limit := 4 * int64(s.server.limits.MaxMessageBytes)
	if s.output.bytes.Add(int64(len(frame.raw))) <= limit {
		select {
		case s.output.queue <- frame:
			return nil
		default:
		}
	}
	s.output.bytes.Add(-int64(len(frame.raw)))
	s.output.cancel(errOutputFull)
	return errOutputFull
}

func (s *session) send(ctx context.Context, message sessionMessage) error {
	frame, err := s.queueReply(message)
	if err != nil {
		return err
	}
	return frame.wait(ctx)
}

func (s *session) queueReply(message sessionMessage) (outgoingFrame, error) {
	raw, err := json.Marshal(message)
	if err != nil {
		return outgoingFrame{}, fmt.Errorf("encode session reply: %w", err)
	}
	frame := outgoingFrame{raw: raw, done: make(chan error, 1)}
	return frame, s.enqueue(frame)
}

func (frame outgoingFrame) wait(ctx context.Context) error {
	select {
	case err := <-frame.done:
		return err
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}

func (s *session) writeOutput(ctx context.Context) {
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case frame := <-s.output.queue:
			writeCtx, cancel := context.WithTimeout(ctx, s.server.limits.WriteTimeout)
			err := s.transport.Send(writeCtx, frame.raw)
			cancel()
			s.output.bytes.Add(-int64(len(frame.raw)))
			if frame.done != nil {
				frame.done <- err
			}
			if err != nil {
				s.output.cancel(err)
				return
			}
		}
	}
}
