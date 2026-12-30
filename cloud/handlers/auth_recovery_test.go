package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"ranpak-cloud/database"
	"ranpak-cloud/middleware"
	"ranpak-cloud/models"
)

func TestAuthDatabaseContention(t *testing.T) {
	initSyncV2TestDB(t)
	user := models.User{Username: "fixture", Password: "unused", Status: models.StatusActive}
	if err := database.DB.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	const secret = "isolated-test-only"
	token, refresh, err := generateTokenPair(user, secret)
	if err != nil {
		t.Fatal(err)
	}
	r := gin.New()
	r.GET("/check", middleware.JWTAuth(secret), func(c *gin.Context) { c.Status(200) })
	r.POST("/refresh", func(c *gin.Context) { c.Set("jwtSecret", secret); Refresh(c) })
	r.POST("/login", Login)
	check := func(path string, want int) {
		t.Helper()
		verb := http.MethodPost
		if path == "/check" {
			verb = http.MethodGet
		}
		data, _ := json.Marshal(gin.H{"refreshToken": refresh, "username": "fixture", "password": "x"})
		req := httptest.NewRequest(verb, path, strings.NewReader(string(data)))
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s status=%d want %d", path, w.Code, want)
		}
	}
	db, _ := database.DB.DB()
	ctx := context.Background()
	// Demonstrate the old rollback-journal failure and the same lock with WAL.
	for _, mode := range []string{"DELETE", "WAL"} {
		db.SetMaxIdleConns(0)
		db.SetMaxIdleConns(2)
		if _, err = db.Exec("PRAGMA journal_mode=" + mode); err != nil {
			t.Fatal(err)
		}
		writer, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = writer.ExecContext(ctx, "BEGIN EXCLUSIVE"); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		if mode == "DELETE" {
			check("/check", 503)
		} else {
			check("/check", 200)
			check("/refresh", 200)
		}
		t.Logf("%s with exclusive writer: %s", mode, time.Since(start))
		if _, err = writer.ExecContext(ctx, "ROLLBACK"); err != nil {
			t.Fatal(err)
		}
		writer.Close()
	}
	database.DB.Model(&user).Update("status", models.StatusPending)
	check("/refresh", 403)
	check("/check", 403)
	db.Close()
	check("/check", 503)
	check("/refresh", 503)
	check("/login", 503)
}
