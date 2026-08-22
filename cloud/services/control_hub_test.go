package services

import (
	"testing"
	"time"
)

func newTestControlHub() *ControlHub {
	return &ControlHub{clients: map[uint]map[string]*ControlClient{}, tickets: map[string]ControlTicket{}}
}

func TestControlTicketIsOneTime(t *testing.T) {
	hub := newTestControlHub()
	token, err := hub.IssueTicket(7, "android")
	if err != nil || token == "" {
		t.Fatalf("IssueTicket failed: %v", err)
	}
	ticket, ok := hub.ConsumeTicket(token)
	if !ok || ticket.UserID != 7 || ticket.DeviceID != "android" {
		t.Fatalf("unexpected ticket: %#v, %v", ticket, ok)
	}
	if _, ok := hub.ConsumeTicket(token); ok {
		t.Fatal("ticket must not be reusable")
	}
}

func TestExpiredControlTicketIsRejected(t *testing.T) {
	hub := newTestControlHub()
	hub.tickets["expired"] = ControlTicket{UserID: 1, DeviceID: "pc", Expires: time.Now().Add(-time.Second)}
	if _, ok := hub.ConsumeTicket("expired"); ok {
		t.Fatal("expired ticket was accepted")
	}
}

func TestControlHubRoutesOnlyToOnlineDevice(t *testing.T) {
	hub := newTestControlHub()
	client := &ControlClient{UserID: 1, DeviceID: "pc", Send: make(chan []byte, 4)}
	hub.Register(client)
	<-client.Send // registration presence event
	if !hub.IsOnline(1, "pc") || hub.IsOnline(2, "pc") {
		t.Fatal("online status leaked across users")
	}
	message := []byte(`{"type":"command.request"}`)
	if err := hub.Send(1, "pc", message); err != nil {
		t.Fatalf("route failed: %v", err)
	}
	if got := <-client.Send; string(got) != string(message) {
		t.Fatalf("unexpected routed message: %s", got)
	}
	if err := hub.Send(1, "missing", message); err == nil {
		t.Fatal("offline route should fail")
	}
	hub.Unregister(client)
}
