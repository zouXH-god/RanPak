package services

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type ControlTicket struct {
	UserID   uint
	DeviceID string
	Expires  time.Time
}

type ControlClient struct {
	UserID   uint
	DeviceID string
	Conn     *websocket.Conn
	Send     chan []byte
}

type ControlHub struct {
	mu      sync.RWMutex
	clients map[uint]map[string]*ControlClient
	tickets map[string]ControlTicket
}

var RealtimeControl = &ControlHub{
	clients: map[uint]map[string]*ControlClient{},
	tickets: map[string]ControlTicket{},
}

func (h *ControlHub) IssueTicket(userID uint, deviceID string) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	for key, ticket := range h.tickets {
		if ticket.Expires.Before(now) {
			delete(h.tickets, key)
		}
	}
	h.tickets[token] = ControlTicket{UserID: userID, DeviceID: deviceID, Expires: now.Add(time.Minute)}
	return token, nil
}

func (h *ControlHub) ConsumeTicket(token string) (ControlTicket, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	ticket, ok := h.tickets[token]
	delete(h.tickets, token)
	return ticket, ok && ticket.Expires.After(time.Now())
}

func (h *ControlHub) Register(client *ControlClient) {
	h.mu.Lock()
	if h.clients[client.UserID] == nil {
		h.clients[client.UserID] = map[string]*ControlClient{}
	}
	old := h.clients[client.UserID][client.DeviceID]
	h.clients[client.UserID][client.DeviceID] = client
	h.mu.Unlock()
	if old != nil && old != client {
		old.Conn.Close()
	}
	h.broadcastPresence(client.UserID, client.DeviceID, true)
}

func (h *ControlHub) Unregister(client *ControlClient) {
	h.mu.Lock()
	current := h.clients[client.UserID][client.DeviceID]
	if current == client {
		delete(h.clients[client.UserID], client.DeviceID)
	}
	h.mu.Unlock()
	if current == client {
		h.broadcastPresence(client.UserID, client.DeviceID, false)
	}
}

func (h *ControlHub) OnlineDevices(userID uint) []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	devices := make([]string, 0, len(h.clients[userID]))
	for deviceID := range h.clients[userID] {
		devices = append(devices, deviceID)
	}
	return devices
}

func (h *ControlHub) IsOnline(userID uint, deviceID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.clients[userID][deviceID] != nil
}

func (h *ControlHub) Disconnect(userID uint, deviceID string) {
	h.mu.RLock()
	client := h.clients[userID][deviceID]
	h.mu.RUnlock()
	if client != nil && client.Conn != nil {
		_ = client.Conn.Close()
	}
}

func (h *ControlHub) Send(userID uint, deviceID string, message []byte) error {
	h.mu.RLock()
	client := h.clients[userID][deviceID]
	h.mu.RUnlock()
	if client == nil {
		return errors.New("目标设备离线")
	}
	select {
	case client.Send <- message:
		return nil
	default:
		return errors.New("目标设备消息队列已满")
	}
}

func (h *ControlHub) broadcastPresence(userID uint, deviceID string, online bool) {
	message, _ := json.Marshal(map[string]interface{}{
		"version": 1, "type": "presence.changed", "deviceId": deviceID,
		"online": online, "timestamp": time.Now().UnixMilli(),
	})
	h.mu.RLock()
	clients := make([]*ControlClient, 0, len(h.clients[userID]))
	for _, client := range h.clients[userID] {
		clients = append(clients, client)
	}
	h.mu.RUnlock()
	for _, client := range clients {
		select {
		case client.Send <- message:
		default:
		}
	}
}

func (h *ControlHub) BroadcastDeviceChanged(userID uint, deviceID string, name string) {
	message, _ := json.Marshal(map[string]interface{}{
		"version": 1, "type": "device.changed", "deviceId": deviceID,
		"name": name, "timestamp": time.Now().UnixMilli(),
	})
	h.mu.RLock()
	clients := make([]*ControlClient, 0, len(h.clients[userID]))
	for _, client := range h.clients[userID] {
		clients = append(clients, client)
	}
	h.mu.RUnlock()
	for _, client := range clients {
		select {
		case client.Send <- message:
		default:
		}
	}
}
