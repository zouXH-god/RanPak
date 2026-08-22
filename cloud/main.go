package main

import (
	"log"
	"ranpak-cloud/config"
	"ranpak-cloud/database"
	"ranpak-cloud/handlers"
	"ranpak-cloud/middleware"

	"github.com/gin-gonic/gin"
)

func main() {
	cfg := config.Load()

	if err := database.Init(cfg.DBPath); err != nil {
		log.Fatalf("数据库初始化失败: %v", err)
	}

	if cfg.Mode == "release" {
		gin.SetMode(gin.ReleaseMode)
	}

	r := gin.Default()

	r.Use(middleware.CORS())

	api := r.Group("/api")
	{
		auth := api.Group("/auth")
		auth.Use(func(c *gin.Context) {
			c.Set("jwtSecret", cfg.JWTSecret)
			c.Next()
		})
		{
			auth.POST("/register", handlers.Register)
			auth.POST("/login", handlers.Login)
			auth.POST("/refresh", handlers.Refresh)
		}

		authProtected := api.Group("/auth")
		authProtected.Use(middleware.JWTAuth(cfg.JWTSecret))
		{
			authProtected.POST("/totp/setup", handlers.TOTPSetup)
			authProtected.POST("/totp/enable", handlers.TOTPEnable)
			authProtected.POST("/totp/disable", handlers.TOTPDisable)
		}

		syncV2 := api.Group("/sync/v2")
		syncV2.Use(middleware.JWTAuth(cfg.JWTSecret))
		{
			syncV2.POST("/devices", handlers.RegisterSyncV2Device)
			syncV2.GET("/devices", handlers.ListSyncV2Devices)
			syncV2.DELETE("/devices/:id", handlers.RevokeSyncV2Device)
			syncV2.POST("/push", handlers.PushSyncV2)
			syncV2.POST("/activate", handlers.ActivateSyncV2)
			syncV2.GET("/pull", handlers.PullSyncV2)
			syncV2.GET("/status", handlers.SyncV2Status)
			syncV2.DELETE("/space", handlers.ResetSyncV2)
		}

		control := api.Group("/control")
		control.Use(middleware.JWTAuth(cfg.JWTSecret))
		{
			control.POST("/devices/register", handlers.RegisterControlDevice)
			control.GET("/devices", handlers.ListControlDevices)
			control.PATCH("/devices/:id/name", handlers.RenameControlDevice)
			control.DELETE("/devices/:id", handlers.RevokeControlDevice)
			control.POST("/ticket", handlers.IssueControlTicket)
		}

		admin := api.Group("/admin")
		admin.Use(middleware.JWTAuth(cfg.JWTSecret))
		admin.Use(middleware.RequireAdmin())
		{
			admin.GET("/settings", handlers.GetServerSettings)
			admin.PUT("/settings", handlers.UpdateServerSettings)
			admin.GET("/users", handlers.ListUsers)
			admin.POST("/users", handlers.CreateUser)
			admin.PUT("/users/:id", handlers.UpdateUser)
			admin.PUT("/users/:id/approve", handlers.ApproveUser)
			admin.DELETE("/users/:id", handlers.DeleteUser)
		}
	}

	r.GET("/api/control/ws", handlers.ControlWebSocket)

	log.Printf("云端同步服务启动于 :%s", cfg.Port)
	if err := r.Run(":" + cfg.Port); err != nil {
		log.Fatalf("服务启动失败: %v", err)
	}
}
