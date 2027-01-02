package dovetail

import "encoding/json"

// JSONObject holds JSON values such as resource attributes and awareness state.
type JSONObject map[string]json.RawMessage

// Document is a JSON:API document with primary data. Data holds a resource,
// a list of resources, or JSON null.
type Document struct {
	Data     json.RawMessage `json:"data"`
	Included []JSONObject    `json:"included,omitempty"`
	Meta     JSONObject      `json:"meta,omitempty"`
}

// ResourceIdentifier identifies one JSON:API resource.
type ResourceIdentifier struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

// StoreOpKind identifies a change to the client's store.
type StoreOpKind uint8

const (
	StoreUpsert StoreOpKind = iota + 1 // Put a document in the store.
	StoreDelete                        // Remove a resource from the store.
)

// StoreOp holds a document for an upsert or a resource reference for a delete.
type StoreOp struct {
	Kind     StoreOpKind
	Document *Document
	Ref      *ResourceIdentifier
}
