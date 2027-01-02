package dovetail

import (
	"strings"
	"testing"
)

func TestParseClientFrame(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		text string
		kind frameKind
	}{
		{"hello", `{"type":"hello","versions":[2,1.0],"token":"token","client":{"name":"app","version":"1"}}`, frameHello},
		{"join", `{"type":"join","id":"j","room":"notes","since":"c1"}`, frameJoin},
		{"leave", `{"type":"leave","id":"l","room":"notes"}`, frameLeave},
		{"ping", `{"type":"ping","id":"p"}`, framePing},
		{"update", `{"type":"doc-update","room":"notes","doc":"a","update":"AQ=="}`, frameDocUpdate},
		{"sync vector", `{"type":"doc-sync","room":"notes","doc":"a","step":1,"stateVector":""}`, frameDocSync},
		{"sync update", `{"type":"doc-sync","room":"notes","doc":"a","step":2,"update":"AQ=="}`, frameDocSync},
		{"awareness", `{"type":"awareness","room":"notes","state":null}`, frameAwareness},
		{"signal", `{"type":"signal","room":"notes","id":"s","to":"peer","data":{"offer":"test"}}`, frameSignal},
		{
			name: "delete",
			text: `{"type":"write","id":"w","room":"notes",
				"op":{"op":"delete","ref":{"type":"note","id":"n"}}}`,
			kind: frameWrite,
		},
		{
			name: "upsert",
			text: `{"type":"write","id":"w","room":"notes",
				"op":{"op":"upsert","document":{"data":{"type":"note","id":"n"}}}}`,
			kind: frameWrite,
		},
		{
			name: "partial notification",
			text: `{"type":"write","id":"w","room":"user:u","op":{"op":"upsert","document":{"data":
				{"type":"notification","id":"n","attributes":{"readAt":null}}}}}`,
			kind: frameWrite,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			frame, err := parseClientFrame([]byte(test.text), defaultLimits)
			if err != nil {
				t.Fatal(err)
			}
			if frame.kind != test.kind {
				t.Errorf("kind = %q, want %q", frame.kind, test.kind)
			}
		})
	}
}

func TestParseClientFrameRejectsInvalidInput(t *testing.T) {
	t.Parallel()
	limits := defaultLimits
	limits.MaxMessageBytes = 256
	limits.MaxNameLength = 12
	limits.MaxDepth = 2
	tests := []struct {
		name string
		text string
		code wireCode
		path string
	}{
		{"malformed", `{"type":`, invalidMessage, ""},
		{"trailing value", `{"type":"ping","id":"p"}{}`, invalidMessage, ""},
		{"invalid UTF-8", "\xff", invalidMessage, ""},
		{"array", `[]`, invalidMessage, ""},
		{"wrong direction", `{"type":"welcome","version":1}`, invalidMessage, "type"},
		{"bytes first", strings.Repeat("é", 129), tooLarge, ""},
		{"UTF-16 name", `{"type":"ping","id":"🙂🙂🙂🙂🙂🙂a"}`, tooLarge, "id"},
		{"null version", `{"type":"hello","versions":[null]}`, invalidMessage, "versions[0]"},
		{"null token", `{"type":"hello","versions":[1],"token":null}`, invalidMessage, "token"},
		{"null cursor", `{"type":"join","id":"j","room":"notes","since":null}`, invalidMessage, "since"},
		{"absent document id", `{"type":"doc-update","room":"notes","update":"AQ=="}`, invalidMessage, "doc"},
		{"base64 newline", `{"type":"doc-update","room":"notes","doc":"a","update":"AAAA\nAAAA"}`, invalidMessage, "update"},
		{"sync step", `{"type":"doc-sync","room":"notes","doc":"a","step":3}`, invalidMessage, "step"},
		{"missing state", `{"type":"awareness","room":"notes"}`, invalidMessage, "state"},
		{"depth", `{"type":"signal","room":"notes","data":{"a":{"b":[]}}}`, tooLarge, "data.a.b"},
		{"nonfinite data", `{"type":"signal","room":"notes","data":{"a":1e400}}`, invalidMessage, "data.a"},
		{
			name: "missing primary data",
			text: `{"type":"write","id":"w","room":"notes","op":{"op":"upsert","document":{}}}`,
			code: invalidMessage,
			path: "op.document.data",
		},
		{
			name: "invalid notification time",
			text: `{"type":"write","id":"w","room":"user:u","op":{"op":"upsert","document":{"data":
				{"type":"notification","id":"n","attributes":{"readAt":"yesterday"}}}}}`,
			code: invalidMessage,
			path: "op.document.data.attributes.readAt",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			_, err := parseClientFrame([]byte(test.text), limits)
			if err == nil || err.code != test.code || err.path != test.path {
				t.Errorf("error = %+v, want code %q and path %q", err, test.code, test.path)
			}
		})
	}
}
