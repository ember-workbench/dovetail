package dovetail

import (
	"encoding/json"
	"unicode/utf8"
)

type frameKind string

const (
	frameHello     frameKind = "hello"
	frameJoin      frameKind = "join"
	frameLeave     frameKind = "leave"
	frameWrite     frameKind = "write"
	framePing      frameKind = "ping"
	frameDocUpdate frameKind = "doc-update"
	frameDocSync   frameKind = "doc-sync"
	frameAwareness frameKind = "awareness"
	frameSignal    frameKind = "signal"
)

type wireCode string

const (
	invalidMessage wireCode = "invalid-message"
	tooLarge       wireCode = "too-large"
)

type frameError struct {
	code   wireCode
	path   string
	detail string
}

func (e *frameError) Error() string {
	if e.path == "" {
		return "the message " + e.detail
	}
	return e.path + " " + e.detail
}

// clientFrame holds a validated client message. Only the hello fields and request ID
// are decoded separately because the session uses them before it calls room logic.
type clientFrame struct {
	kind     frameKind
	id       string
	versions []float64
	token    string
	body     JSONObject
}

func (frame clientFrame) text(field string) string {
	return jsonText(frame.body[field])
}

func jsonText(raw json.RawMessage) string {
	var value string
	// A missing field or a value of another type gives an empty string.
	_ = json.Unmarshal(raw, &value)
	return value
}

func parseClientFrame(text []byte, limits Limits) (clientFrame, *frameError) {
	if len(text) > limits.MaxMessageBytes {
		return clientFrame{}, &frameError{code: tooLarge, detail: "exceeds the frame size limit"}
	}
	if !utf8.Valid(text) || !json.Valid(text) {
		return clientFrame{}, &frameError{code: invalidMessage, detail: "must be UTF-8 JSON"}
	}

	check := frameValidator{limits: limits}
	body := check.object(text, "")
	frame := clientFrame{kind: frameKind(check.text(body["type"], "type")), body: body}
	check.client(&frame)
	if check.err != nil {
		return clientFrame{}, check.err
	}
	return frame, nil
}

func (c *frameValidator) client(frame *clientFrame) {
	body := frame.body
	switch frame.kind {
	case frameHello:
		c.hello(frame)
	case framePing:
		frame.id = c.name(body["id"], "id")
	case frameJoin, frameLeave, frameWrite:
		frame.id = c.name(body["id"], "id")
		room := c.name(body["room"], "room")
		if frame.kind == frameJoin {
			c.optionalName(body, "since", "")
		}
		if frame.kind == frameWrite {
			c.storeOp(body["op"], isUserRoom(room))
		}
	case frameDocUpdate, frameDocSync:
		c.documentFrame(frame)
	case frameAwareness:
		c.name(body["room"], "room")
		c.optionalName(body, "clientId", "")
		if !isNull(body["state"]) {
			c.jsonObject(body["state"], "state")
		}
	case frameSignal:
		c.signal(frame)
	default:
		c.invalid("type", "is not a client message type")
	}
}

func (c *frameValidator) hello(frame *clientFrame) {
	body := frame.body
	versions := c.array(body["versions"], "versions")
	frame.versions = make([]float64, 0, len(versions))
	for index, raw := range versions {
		frame.versions = append(frame.versions, c.integer(raw, indexPath("versions", index)))
	}
	if token, exists := body["token"]; exists {
		frame.token = c.text(token, "token")
	}
	if value, exists := body["client"]; exists {
		client := c.object(value, "client")
		c.name(client["name"], "client.name")
		c.name(client["version"], "client.version")
	}
}

func (c *frameValidator) documentFrame(frame *clientFrame) {
	body := frame.body
	c.name(body["room"], "room")
	c.name(body["doc"], "doc")
	if frame.kind == frameDocUpdate {
		c.base64(body["update"], "update")
		c.optionalName(body, "origin", "")
		return
	}
	switch c.integer(body["step"], "step") {
	case 1:
		c.base64(body["stateVector"], "stateVector")
	case 2:
		c.base64(body["update"], "update")
	default:
		c.invalid("step", "must be 1 or 2")
	}
}

func (c *frameValidator) signal(frame *clientFrame) {
	body := frame.body
	c.name(body["room"], "room")
	frame.id = c.optionalName(body, "id", "")
	c.optionalName(body, "to", "")
	c.optionalName(body, "from", "")
	if value, exists := body["user"]; exists {
		user := c.object(value, "user")
		c.name(user["id"], "user.id")
	}
	c.jsonObject(body["data"], "data")
}
