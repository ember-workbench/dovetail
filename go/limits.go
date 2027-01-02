package dovetail

import (
	"errors"
	"time"
)

// Limits bounds each session and its frames. A zero value selects the default for that field.
type Limits struct {
	MaxMessageBytes      int
	MaxNameLength        int
	MaxDepth             int
	MaxConnections       int
	MaxMessagesPerSecond int
	MaxSignalBytes       int
	MaxSignalsPerSecond  int
	SignalBurst          int
	MaxRooms             int
	FeedHistory          int
	FeedHistoryBytes     int
	RoomIdleTimeout      time.Duration
	AwarenessTimeout     time.Duration
	PingInterval         time.Duration
	HelloTimeout         time.Duration
	WriteTimeout         time.Duration
}

var defaultLimits = Limits{
	MaxMessageBytes:      1024 * 1024,
	MaxNameLength:        256,
	MaxDepth:             32,
	MaxConnections:       10_000,
	MaxMessagesPerSecond: 200,
	MaxSignalBytes:       16_384,
	MaxSignalsPerSecond:  20,
	SignalBurst:          60,
	MaxRooms:             100,
	FeedHistory:          1000,
	FeedHistoryBytes:     1024 * 1024,
	RoomIdleTimeout:      10 * time.Minute,
	AwarenessTimeout:     30 * time.Second,
	PingInterval:         30 * time.Second,
	HelloTimeout:         10 * time.Second,
	WriteTimeout:         10 * time.Second,
}

func (limits Limits) withDefaults() (Limits, error) {
	integers := []struct {
		value        *int
		defaultValue int
	}{
		{value: &limits.MaxMessageBytes, defaultValue: defaultLimits.MaxMessageBytes},
		{value: &limits.MaxNameLength, defaultValue: defaultLimits.MaxNameLength},
		{value: &limits.MaxDepth, defaultValue: defaultLimits.MaxDepth},
		{value: &limits.MaxConnections, defaultValue: defaultLimits.MaxConnections},
		{value: &limits.MaxMessagesPerSecond, defaultValue: defaultLimits.MaxMessagesPerSecond},
		{value: &limits.MaxSignalBytes, defaultValue: defaultLimits.MaxSignalBytes},
		{value: &limits.MaxSignalsPerSecond, defaultValue: defaultLimits.MaxSignalsPerSecond},
		{value: &limits.SignalBurst, defaultValue: defaultLimits.SignalBurst},
		{value: &limits.MaxRooms, defaultValue: defaultLimits.MaxRooms},
		{value: &limits.FeedHistory, defaultValue: defaultLimits.FeedHistory},
		{value: &limits.FeedHistoryBytes, defaultValue: defaultLimits.FeedHistoryBytes},
	}
	for _, field := range integers {
		if *field.value < 0 {
			return Limits{}, errors.New("session limits must be zero or positive")
		}
		if *field.value == 0 {
			*field.value = field.defaultValue
		}
	}
	durations := []struct {
		value        *time.Duration
		defaultValue time.Duration
	}{
		{&limits.HelloTimeout, defaultLimits.HelloTimeout},
		{&limits.WriteTimeout, defaultLimits.WriteTimeout},
		{&limits.RoomIdleTimeout, defaultLimits.RoomIdleTimeout},
		{&limits.AwarenessTimeout, defaultLimits.AwarenessTimeout},
		{&limits.PingInterval, defaultLimits.PingInterval},
	}
	for _, field := range durations {
		if *field.value < 0 {
			return Limits{}, errors.New("timeouts must be zero or positive")
		}
		if *field.value == 0 {
			*field.value = field.defaultValue
		}
	}
	return limits, nil
}
