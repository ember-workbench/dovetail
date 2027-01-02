package dovetail

import (
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"
)

const notificationType = "notification"
const userRoomPrefix = "user:"

var isoDateTime = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$`)

func (c *frameValidator) storeOp(raw json.RawMessage, room string) {
	op := c.object(raw, "op")
	switch c.text(op["op"], "op.op") {
	case "upsert":
		c.document(op["document"], strings.HasPrefix(room, userRoomPrefix) && len(room) > len(userRoomPrefix))
	case "delete":
		c.identifier(op["ref"], "op.ref")
	default:
		c.invalid("op.op", "must be upsert or delete")
	}
}

func (c *frameValidator) document(raw json.RawMessage, partial bool) {
	const path = "op.document"
	document := c.object(raw, path)
	c.resources(document["data"], path+".data", partial)
	if included, exists := document["included"]; exists {
		for index, resource := range c.array(included, path+".included") {
			c.resource(resource, indexPath(path+".included", index), partial)
		}
	}
	c.optionalJSON(document, "meta", path)
}

func (c *frameValidator) resources(raw json.RawMessage, path string, partial bool) {
	if isNull(raw) {
		return
	}
	if len(raw) > 0 && raw[0] == '[' {
		for index, resource := range c.array(raw, path) {
			c.resource(resource, indexPath(path, index), partial)
		}
		return
	}
	if len(raw) == 0 {
		c.invalid(path, "is required")
		return
	}
	c.resource(raw, path, partial)
}

func (c *frameValidator) resource(raw json.RawMessage, path string, partial bool) {
	resource := c.object(raw, path)
	kind := c.name(resource["type"], path+".type")
	c.name(resource["id"], path+".id")
	c.optionalJSON(resource, "attributes", path)
	if rawRelationships, exists := resource["relationships"]; exists {
		relationships := c.object(rawRelationships, path+".relationships")
		for _, key := range slices.Sorted(maps.Keys(relationships)) {
			c.relationship(relationships[key], path+".relationships."+key)
		}
	}
	c.optionalJSON(resource, "links", path)
	c.optionalJSON(resource, "meta", path)
	if kind == notificationType {
		c.notification(resource, path, partial)
	}
}

func (c *frameValidator) relationship(raw json.RawMessage, path string) {
	relation := c.object(raw, path)
	data := relation["data"]
	switch {
	case len(data) > 0 && data[0] == '[':
		for index, ref := range c.array(data, path+".data") {
			c.identifier(ref, indexPath(path+".data", index))
		}
	case !isNull(data):
		c.identifier(data, path+".data")
	}
	c.jsonValue(raw, path)
}

func (c *frameValidator) identifier(raw json.RawMessage, path string) {
	ref := c.object(raw, path)
	c.name(ref["type"], path+".type")
	c.name(ref["id"], path+".id")
}

func (c *frameValidator) notification(resource JSONObject, path string, partial bool) {
	raw, exists := resource["attributes"]
	if partial && !exists {
		return
	}
	attributes := c.object(raw, path+".attributes")
	if verb, exists := attributes["verb"]; exists || !partial {
		c.name(verb, path+".attributes.verb")
	}
	c.notificationTimes(attributes, path+".attributes", partial)
	if raw, exists := resource["relationships"]; exists || !partial {
		relationships := c.object(raw, path+".relationships")
		for _, key := range []string{"actor", "target"} {
			relationPath := path + ".relationships." + key
			relation := c.object(relationships[key], relationPath)
			c.identifier(relation["data"], relationPath+".data")
		}
	}
}

func (c *frameValidator) notificationTimes(attributes JSONObject, path string, partial bool) {
	for _, key := range []string{"createdAt", "readAt", "seenAt", "archivedAt"} {
		raw, exists := attributes[key]
		if !exists && (partial || key == "archivedAt") {
			continue
		}
		if isNull(raw) && key != "createdAt" {
			continue
		}
		datePath := fieldPath(path, key)
		value := c.text(raw, datePath)
		if _, err := time.Parse(time.RFC3339Nano, value); err != nil || !isoDateTime.MatchString(value) {
			c.invalid(datePath, "must be an ISO 8601 date-time")
		}
	}
}
