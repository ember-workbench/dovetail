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
	}
	for _, field := range integers {
		if *field.value < 0 {
			return Limits{}, errors.New("session limits must be zero or positive")
		}
		if *field.value == 0 {
			*field.value = field.defaultValue
		}
	}
	if limits.HelloTimeout < 0 || limits.WriteTimeout < 0 {
		return Limits{}, errors.New("session timeouts must be zero or positive")
	}
	if limits.HelloTimeout == 0 {
		limits.HelloTimeout = defaultLimits.HelloTimeout
	}
	if limits.WriteTimeout == 0 {
		limits.WriteTimeout = defaultLimits.WriteTimeout
	}
	return limits, nil
}
