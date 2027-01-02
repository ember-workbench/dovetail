package dovetail

import "time"

// frameRate permits an initial burst and refills at the configured rate.
type frameRate struct {
	perSecond float64
	burst     float64
	available float64
	countedAt time.Time
}

func newFrameRate(perSecond int, burst int, now time.Time) frameRate {
	return frameRate{perSecond: float64(perSecond), burst: float64(burst), available: float64(burst), countedAt: now}
}

func (rate *frameRate) take(now time.Time) bool {
	elapsed := max(0, now.Sub(rate.countedAt).Seconds())
	rate.available = min(rate.burst, rate.available+elapsed*rate.perSecond)
	rate.countedAt = now
	if rate.available < 1 {
		return false
	}
	rate.available--
	return true
}
