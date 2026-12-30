package handlers

import "testing"

func TestControlMessageAllowlist(t *testing.T) {
	for _, value := range []string{"codex.request", "codex.response", "codex.event", "command.request", "file.chunk"} {
		if !allowedControlMessageType(value) {
			t.Fatalf("expected %s to be forwarded", value)
		}
	}
	for _, value := range []string{"codex.exec", "codex.auth", "codex.pair", "presence.changed", ""} {
		if allowedControlMessageType(value) {
			t.Fatalf("unexpected forwarded type %s", value)
		}
	}
}
