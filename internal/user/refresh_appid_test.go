package user

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/MrF1ow/go-core/pkg/jwt"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

func TestRefreshTokenRejectsHeaderAppDifferentFromToken(t *testing.T) {
	gin.SetMode(gin.TestMode)
	jwt.Init("test-jwt-secret-that-is-at-least-32-bytes-long!", 15*time.Minute, 720*time.Hour)
	appA := "11111111-1111-1111-1111-111111111111"
	appB := uuid.MustParse("22222222-2222-2222-2222-222222222222")

	refresh, err := jwt.GenerateRefreshToken(appA, "user-1", "", nil, 0)
	if err != nil {
		t.Fatalf("generate refresh token: %v", err)
	}

	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("app_id", appB); c.Next() })
	r.POST("/refresh-token", (&Handler{}).RefreshToken) // nil Service: must be rejected before it is used

	req := httptest.NewRequest(http.MethodPost, "/refresh-token", strings.NewReader(`{"refresh_token":"`+refresh+`"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-App-ID", appB.String())
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusForbidden {
		t.Fatalf("want 403, got %d (%s)", w.Code, w.Body.String())
	}
}

func TestRefreshTokenIgnoresInjectedDefaultApp(t *testing.T) {
	gin.SetMode(gin.TestMode)
	jwt.Init("test-jwt-secret-that-is-at-least-32-bytes-long!", 15*time.Minute, 720*time.Hour)
	refresh, err := jwt.GenerateRefreshToken("11111111-1111-1111-1111-111111111111", "user-1", "", nil, 0)
	if err != nil {
		t.Fatalf("generate refresh token: %v", err)
	}

	r := gin.New()
	// Single-tenant mode injects the default app when the client sent no X-App-ID.
	r.Use(func(c *gin.Context) {
		c.Set("app_id", uuid.MustParse("00000000-0000-0000-0000-000000000001"))
		c.Next()
	})
	r.POST("/refresh-token", func(c *gin.Context) {
		defer func() { _ = recover() }() // a nil Service is fine: only the app check is under test
		(&Handler{}).RefreshToken(c)
	})

	req := httptest.NewRequest(http.MethodPost, "/refresh-token", strings.NewReader(`{"refresh_token":"`+refresh+`"}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code == http.StatusForbidden {
		t.Fatalf("got 403 although the client sent no X-App-ID (%s)", w.Body.String())
	}
}

func TestRefreshLogAppIDPrefersTokenApp(t *testing.T) {
	gin.SetMode(gin.TestMode)
	injected := uuid.MustParse("00000000-0000-0000-0000-000000000001")
	tokenApp := uuid.MustParse("22222222-2222-2222-2222-222222222222")

	newCtx := func() *gin.Context {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Set("app_id", injected)
		return c
	}

	if got, ok := refreshLogAppID(newCtx(), tokenApp.String()); !ok || got != tokenApp {
		t.Errorf("token app: got %v, %v; want %v", got, ok, tokenApp)
	}
	if got, ok := refreshLogAppID(newCtx(), ""); !ok || got != injected {
		t.Errorf("no token app: got %v, %v; want context app %v", got, ok, injected)
	}
	empty, _ := gin.CreateTestContext(httptest.NewRecorder())
	if _, ok := refreshLogAppID(empty, ""); ok {
		t.Error("no token app and no context app: want ok=false")
	}
}
