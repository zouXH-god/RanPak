package handlers

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ranpak-cloud/database"
	"ranpak-cloud/middleware"
	"ranpak-cloud/models"
	"ranpak-cloud/services"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"gorm.io/gorm"
)

func controlTokenHash(token string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(token))) }

func requireControlDevice(c *gin.Context) (*models.ControlDevice, bool) {
	deviceID := c.GetHeader("X-RanPak-Device-ID")
	token := c.GetHeader("X-RanPak-Device-Token")
	if deviceID == "" || token == "" {
		c.JSON(http.StatusForbidden, gin.H{"code": 403, "message": "缺少控制设备凭证"})
		return nil, false
	}
	var device models.ControlDevice
	userID := c.MustGet("userId").(uint)
	err := database.DB.Where("user_id=? AND device_id=? AND revoked_at IS NULL", userID, deviceID).First(&device).Error
	if middleware.DatabaseUnavailable(c, err) {
		return nil, false
	}
	if err != nil ||
		subtle.ConstantTimeCompare([]byte(device.TokenHash), []byte(controlTokenHash(token))) != 1 {
		c.JSON(http.StatusForbidden, gin.H{"code": 403, "message": "控制设备未注册、已撤销或凭证无效"})
		return nil, false
	}
	return &device, true
}

func RegisterControlDevice(c *gin.Context) {
	userID := c.MustGet("userId").(uint)
	var req struct {
		DeviceID     string                 `json:"deviceId" binding:"required,max=64"`
		DeviceToken  string                 `json:"deviceToken" binding:"required,min=32,max=128"`
		Name         string                 `json:"name" binding:"required,max=128"`
		Platform     string                 `json:"platform" binding:"required,max=32"`
		AppVersion   string                 `json:"appVersion" binding:"max=32"`
		Capabilities map[string]interface{} `json:"capabilities"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"code": 400, "message": "设备注册参数错误"})
		return
	}
	capabilities, _ := json.Marshal(req.Capabilities)
	now := time.Now()
	var existing models.ControlDevice
	err := database.DB.Where("user_id=? AND device_id=?", userID, req.DeviceID).First(&existing).Error
	if err == nil {
		if existing.RevokedAt != nil || subtle.ConstantTimeCompare([]byte(existing.TokenHash), []byte(controlTokenHash(req.DeviceToken))) != 1 {
			c.JSON(http.StatusForbidden, gin.H{"code": 403, "message": "设备凭证无效或设备已撤销"})
			return
		}
		if !existing.NameCustomized {
			existing.Name = req.Name
		}
		existing.Platform, existing.AppVersion = req.Platform, req.AppVersion
		existing.Capabilities, existing.LastSeenAt = string(capabilities), now
		if middleware.DatabaseUnavailable(c, database.DB.Save(&existing).Error) {
			return
		}
		c.JSON(http.StatusOK, gin.H{"code": 200, "data": controlDeviceJSON(existing)})
		return
	}
	if err != gorm.ErrRecordNotFound {
		c.JSON(http.StatusInternalServerError, gin.H{"code": 500, "message": "设备注册失败"})
		return
	}
	device := models.ControlDevice{UserID: userID, DeviceID: req.DeviceID, Name: req.Name, Platform: req.Platform, AppVersion: req.AppVersion, Capabilities: string(capabilities), TokenHash: controlTokenHash(req.DeviceToken), LastSeenAt: now}
	if database.DB.Create(&device).Error != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"code": 500, "message": "设备注册失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"code": 200, "data": controlDeviceJSON(device)})
}

func ListControlDevices(c *gin.Context) {
	device, ok := requireControlDevice(c)
	if !ok {
		return
	}
	var rows []models.ControlDevice
	if middleware.DatabaseUnavailable(c, database.DB.Where("user_id=? AND revoked_at IS NULL", device.UserID).Order("created_at").Find(&rows).Error) {
		return
	}
	out := make([]gin.H, 0, len(rows))
	for _, row := range rows {
		value := controlDeviceJSON(row)
		value["online"] = services.RealtimeControl.IsOnline(device.UserID, row.DeviceID)
		out = append(out, value)
	}
	c.JSON(http.StatusOK, gin.H{"code": 200, "data": out})
}

func IssueControlTicket(c *gin.Context) {
	device, ok := requireControlDevice(c)
	if !ok {
		return
	}
	ticket, err := services.RealtimeControl.IssueTicket(device.UserID, device.DeviceID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"code": 500, "message": "连接票据创建失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"code": 200, "data": gin.H{"ticket": ticket, "expiresIn": 60}})
}

func RevokeControlDevice(c *gin.Context) {
	current, ok := requireControlDevice(c)
	if !ok {
		return
	}
	targetID := c.Param("id")
	now := time.Now()
	result := database.DB.Model(&models.ControlDevice{}).
		Where("user_id=? AND device_id=? AND revoked_at IS NULL", current.UserID, targetID).
		Update("revoked_at", now)
	if result.RowsAffected == 0 {
		c.JSON(http.StatusNotFound, gin.H{"code": 404, "message": "控制设备不存在"})
		return
	}
	services.RealtimeControl.Disconnect(current.UserID, targetID)
	c.JSON(http.StatusOK, gin.H{"code": 200, "data": true})
}

func RenameControlDevice(c *gin.Context) {
	current, ok := requireControlDevice(c)
	if !ok {
		return
	}
	var req struct {
		Name string `json:"name" binding:"required,max=128"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Name) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"code": 400, "message": "设备名称不能为空且不能超过 128 个字符"})
		return
	}
	name := strings.TrimSpace(req.Name)
	result := database.DB.Model(&models.ControlDevice{}).
		Where("user_id=? AND device_id=? AND revoked_at IS NULL", current.UserID, c.Param("id")).
		Updates(map[string]interface{}{"name": name, "name_customized": true})
	if result.Error != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"code": 500, "message": "设备名称更新失败"})
		return
	}
	if result.RowsAffected == 0 {
		c.JSON(http.StatusNotFound, gin.H{"code": 404, "message": "控制设备不存在"})
		return
	}
	services.RealtimeControl.BroadcastDeviceChanged(current.UserID, c.Param("id"), name)
	c.JSON(http.StatusOK, gin.H{"code": 200, "data": gin.H{"deviceId": c.Param("id"), "name": name}})
}

func ControlWebSocket(c *gin.Context) {
	ticket, ok := services.RealtimeControl.ConsumeTicket(c.Query("ticket"))
	if !ok {
		c.JSON(http.StatusUnauthorized, gin.H{"code": 401, "message": "连接票据无效或已过期"})
		return
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool {
		origin := r.Header.Get("Origin")
		return origin == "" || strings.HasPrefix(origin, "http://127.0.0.1") || strings.HasPrefix(origin, "http://localhost")
	}}
	conn, err := upgrader.Upgrade(c.Writer, c.Request, nil)
	if err != nil {
		return
	}
	client := &services.ControlClient{UserID: ticket.UserID, DeviceID: ticket.DeviceID, Conn: conn, Send: make(chan []byte, 64)}
	services.RealtimeControl.Register(client)
	database.DB.Model(&models.ControlDevice{}).Where("user_id=? AND device_id=?", ticket.UserID, ticket.DeviceID).Update("last_seen_at", time.Now())

	snapshot, _ := json.Marshal(gin.H{"version": 1, "type": "presence.snapshot", "onlineDeviceIds": services.RealtimeControl.OnlineDevices(ticket.UserID), "timestamp": time.Now().UnixMilli()})
	client.Send <- snapshot

	done := make(chan struct{})
	stopWriter := make(chan struct{})
	go func() {
		defer close(done)
		ping := time.NewTicker(20 * time.Second)
		defer ping.Stop()
		for {
			select {
			case <-stopWriter:
				return
			case message := <-client.Send:
				conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if conn.WriteMessage(websocket.TextMessage, message) != nil {
					return
				}
			case <-ping.C:
				conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if conn.WriteMessage(websocket.PingMessage, nil) != nil {
					return
				}
			}
		}
	}()

	// 截屏命令会携带压缩后的 JPEG；为控制消息保留足够空间，同时维持明确上限。
	conn.SetReadLimit(5 * 1024 * 1024)
	conn.SetReadDeadline(time.Now().Add(50 * time.Second))
	conn.SetPongHandler(func(string) error { conn.SetReadDeadline(time.Now().Add(50 * time.Second)); return nil })
	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			break
		}
		conn.SetReadDeadline(time.Now().Add(50 * time.Second))
		var incoming struct {
			Version        int             `json:"version"`
			ID             string          `json:"id"`
			Type           string          `json:"type"`
			TargetDeviceID string          `json:"targetDeviceId"`
			SessionID      string          `json:"sessionId"`
			Payload        json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(raw, &incoming) != nil {
			continue
		}
		if incoming.Type == "presence.heartbeat" {
			ack, _ := json.Marshal(gin.H{"version": 1, "type": "presence.heartbeatAck", "timestamp": time.Now().UnixMilli()})
			select {
			case client.Send <- ack:
			default:
			}
			continue
		}
		if !allowedControlMessageType(incoming.Type) || incoming.TargetDeviceID == "" || incoming.TargetDeviceID == ticket.DeviceID {
			continue
		}
		outgoing, _ := json.Marshal(gin.H{
			"version": 1, "id": incoming.ID, "type": incoming.Type,
			"sourceDeviceId": ticket.DeviceID, "targetDeviceId": incoming.TargetDeviceID,
			"sessionId": incoming.SessionID, "timestamp": time.Now().UnixMilli(), "payload": incoming.Payload,
		})
		if err := services.RealtimeControl.Send(ticket.UserID, incoming.TargetDeviceID, outgoing); err != nil {
			failure, _ := json.Marshal(gin.H{"version": 1, "id": incoming.ID, "type": "delivery.failed", "targetDeviceId": incoming.TargetDeviceID, "message": err.Error(), "timestamp": time.Now().UnixMilli()})
			select {
			case client.Send <- failure:
			default:
			}
		}
	}
	services.RealtimeControl.Unregister(client)
	close(stopWriter)
	conn.Close()
	<-done
	database.DB.Model(&models.ControlDevice{}).Where("user_id=? AND device_id=?", ticket.UserID, ticket.DeviceID).Update("last_seen_at", time.Now())
}

func allowedControlMessageType(messageType string) bool {
	switch messageType {
	case "command.request", "command.result", "state.update", "session.offer", "session.answer", "session.close",
		"file.offer", "file.accept", "file.chunk", "file.ack", "file.complete", "file.cancel",
		"codex.request", "codex.response", "codex.event":
		return true
	default:
		return false
	}
}

func controlDeviceJSON(device models.ControlDevice) gin.H {
	var capabilities interface{} = map[string]interface{}{}
	_ = json.Unmarshal([]byte(device.Capabilities), &capabilities)
	return gin.H{"deviceId": device.DeviceID, "name": device.Name, "platform": device.Platform, "appVersion": device.AppVersion, "capabilities": capabilities, "lastSeenAt": device.LastSeenAt}
}
