package dovetail

import (
	"bytes"
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"unicode/utf16"
)

var standardBase64 = regexp.MustCompile("^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$")

// frameValidator keeps the first error so later field checks cannot replace it.
type frameValidator struct {
	limits Limits
	err    *frameError
}

func (c *frameValidator) fail(code wireCode, path, detail string) {
	if c.err == nil {
		c.err = &frameError{code: code, path: path, detail: detail}
	}
}

func (c *frameValidator) invalid(path, detail string) {
	c.fail(invalidMessage, path, detail)
}

func (c *frameValidator) object(raw json.RawMessage, path string) JSONObject {
	if c.err != nil {
		return nil
	}
	var value JSONObject
	if err := json.Unmarshal(raw, &value); err != nil || value == nil {
		c.invalid(path, "must be an object")
	}
	return value
}

func (c *frameValidator) array(raw json.RawMessage, path string) []json.RawMessage {
	if c.err != nil {
		return nil
	}
	var value []json.RawMessage
	if err := json.Unmarshal(raw, &value); err != nil || value == nil {
		c.invalid(path, "must be an array")
	}
	return value
}

func (c *frameValidator) text(raw json.RawMessage, path string) string {
	if c.err != nil {
		return ""
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil || isNull(raw) {
		c.invalid(path, "must be a string")
	}
	return value
}

func (c *frameValidator) name(raw json.RawMessage, path string) string {
	name := c.text(raw, path)
	if name == "" {
		c.invalid(path, "must not be empty")
		return ""
	}
	// The reference parser counts UTF-16 code units.
	length := 0
	for _, character := range name {
		length += utf16.RuneLen(character)
		if length > c.limits.MaxNameLength {
			c.fail(tooLarge, path, "exceeds the name length limit")
			return ""
		}
	}
	return name
}

func (c *frameValidator) optionalName(object JSONObject, key, path string) string {
	if raw, exists := object[key]; exists {
		return c.name(raw, fieldPath(path, key))
	}
	return ""
}

func (c *frameValidator) integer(raw json.RawMessage, path string) float64 {
	if c.err != nil {
		return 0
	}
	var value float64
	if err := json.Unmarshal(raw, &value); err != nil || isNull(raw) || math.Trunc(value) != value {
		c.invalid(path, "must be an integer")
	}
	return value
}

func (c *frameValidator) base64(raw json.RawMessage, path string) {
	if !standardBase64.MatchString(c.text(raw, path)) {
		c.invalid(path, "must be base64")
	}
}

func (c *frameValidator) jsonObject(raw json.RawMessage, path string) {
	c.object(raw, path)
	c.jsonValue(raw, path)
}

func (c *frameValidator) optionalJSON(object JSONObject, key, path string) {
	if raw, exists := object[key]; exists {
		c.jsonObject(raw, fieldPath(path, key))
	}
}

func (c *frameValidator) jsonValue(raw json.RawMessage, path string) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	c.walkJSON(decoder, path, 0)
}

func (c *frameValidator) walkJSON(decoder *json.Decoder, path string, depth int) {
	if c.err != nil {
		return
	}
	token, err := decoder.Token()
	if err != nil {
		c.invalid(path, "must be JSON")
		return
	}
	switch value := token.(type) {
	case json.Delim:
		if depth >= c.limits.MaxDepth {
			c.fail(tooLarge, path, "exceeds the JSON depth limit")
			return
		}
		c.walkContainer(decoder, value, path, depth+1)
	case json.Number:
		if _, err := value.Float64(); err != nil {
			c.invalid(path, "must be a finite number")
		}
	}
}

func (c *frameValidator) walkContainer(decoder *json.Decoder, delimiter json.Delim, path string, depth int) {
	for index := 0; c.err == nil && decoder.More(); index++ {
		itemPath := indexPath(path, index)
		if delimiter == '{' {
			token, err := decoder.Token()
			key, ok := token.(string)
			if err != nil || !ok {
				c.invalid(path, "must have string keys")
				return
			}
			itemPath = fieldPath(path, key)
		}
		c.walkJSON(decoder, itemPath, depth)
	}
	if c.err == nil {
		if _, err := decoder.Token(); err != nil {
			c.invalid(path, "must be JSON")
		}
	}
}

func isNull(raw json.RawMessage) bool {
	return bytes.Equal(raw, []byte("null"))
}

func fieldPath(parent, field string) string {
	if parent == "" {
		return field
	}
	return parent + "." + field
}

func indexPath(parent string, index int) string {
	return parent + "[" + strconv.Itoa(index) + "]"
}
