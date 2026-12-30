package database

import (
	"fmt"
	"os"
	"path/filepath"
	"ranpak-cloud/models"
	"strings"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

var DB *gorm.DB

func Init(dbPath string) error {
	dir := filepath.Dir(dbPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}

	// Apply to every pooled connection, including new ones after reconnect.
	sep := "?"
	if strings.Contains(dbPath, "?") {
		sep = "&"
	}
	db, err := gorm.Open(sqlite.Open(dbPath+sep+"_pragma=busy_timeout(5000)&_txlock=immediate"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Warn),
	})
	if err != nil {
		return err
	}

	// Readers (including authentication) must not wait for a sync writer to commit.
	if dbPath != ":memory:" && !strings.Contains(dbPath, "mode=memory") {
		var mode string
		if err := db.Raw("PRAGMA journal_mode=WAL").Scan(&mode).Error; err != nil {
			return fmt.Errorf("enable SQLite WAL: %w", err)
		}
		if !strings.EqualFold(mode, "wal") {
			return fmt.Errorf("SQLite journal mode: %s", mode)
		}
	}

	if err := db.AutoMigrate(&models.User{}, &models.SyncData{}, &models.ServerSettings{}, &models.SyncDevice{}, &models.SyncOperation{}, &models.SyncAccountState{}, &models.ControlDevice{}); err != nil {
		return err
	}

	// user_id + data_type 复合唯一索引
	db.Exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_user_type ON sync_data(user_id, data_type)")
	// v2 早期版本曾对 op_id 建全局唯一索引；改为账号内幂等，避免跨账号互相影响。
	db.Exec("DROP INDEX IF EXISTS idx_sync_operations_op_id")
	db.Exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_user_op ON sync_operations(user_id, op_id)")

	// 确保存在默认服务器设置行
	var count int64
	db.Model(&models.ServerSettings{}).Count(&count)
	if count == 0 {
		db.Create(&models.ServerSettings{
			ID:                1,
			AllowRegistration: true,
			RequireApproval:   false,
		})
	}

	DB = db
	return nil
}
