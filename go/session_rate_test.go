package dovetail

import (
	"testing"
	"time"
)

func TestFrameRate(t *testing.T) {
	t.Parallel()
	now := time.Unix(0, 0)
	rate := newFrameRate(2, 2, now)
	for range 2 {
		if !rate.take(now) {
			t.Fatal("the initial burst must allow two frames")
		}
	}
	if rate.take(now) || rate.take(now.Add(-time.Second)) {
		t.Fatal("the rate limit must drop frames before a refill")
	}
	if !rate.take(now.Add(time.Second)) {
		t.Fatal("a frame must pass after a refill")
	}
}
