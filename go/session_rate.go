package dovetail

import "time"

// frameRate permits an initial burst of one second of frames and refills at the same rate.
type frameRate struct {
	perSecond float64
	available float64
	countedAt time.Time
}

func newFrameRate(perSecond int, now time.Time) frameRate {
	return frameRate{perSecond: float64(perSecond), available: float64(perSecond), countedAt: now}
}

func (rate *frameRate) take(now time.Time) bool {
	elapsed := max(0, now.Sub(rate.countedAt).Seconds())
	rate.available = min(rate.perSecond, rate.available+elapsed*rate.perSecond)
	rate.countedAt = now
	if rate.available < 1 {
		return false
	}
	rate.available--
	return true
}
