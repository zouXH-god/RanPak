package models

import "time"

type ControlDevice struct {
	ID             uint       `json:"-" gorm:"primaryKey"`
	UserID         uint       `json:"-" gorm:"uniqueIndex:idx_control_user_device;not null"`
	DeviceID       string     `json:"deviceId" gorm:"uniqueIndex:idx_control_user_device;size:64;not null"`
	Name           string     `json:"name" gorm:"size:128"`
	NameCustomized bool       `json:"-" gorm:"not null;default:false"`
	Platform       string     `json:"platform" gorm:"size:32"`
	AppVersion     string     `json:"appVersion" gorm:"size:32"`
	Capabilities   string     `json:"-" gorm:"type:text"`
	TokenHash      string     `json:"-" gorm:"size:64;not null"`
	LastSeenAt     time.Time  `json:"lastSeenAt"`
	RevokedAt      *time.Time `json:"revokedAt"`
	CreatedAt      time.Time  `json:"createdAt"`
	UpdatedAt      time.Time  `json:"updatedAt"`
}
