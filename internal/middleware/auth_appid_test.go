package middleware

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/MrF1ow/go-core/pkg/jwt"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

func appIDTestRouter(multiTenant bool, reached *uuid.UUID) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(AppIDMiddleware(multiTenant, "/admin-gui"))
	r.Use(AuthMiddleware())
	r.GET("/me", func(c *gin.Context) {
		v, _ := c.Get(AppIDKey)
		if id, ok := v.(uuid.UUID); ok {
			*reached = id
		}
		c.Status(http.StatusOK)
	})
	return r
}

func appIDTestRequest(t *testing.T, r *gin.Engine, tokenApp, headerApp string) *httptest.ResponseRecorder {
	t.Helper()
	token, err := jwt.GenerateAccessToken(tokenApp, "user-1", "", nil, 0)
	if err != nil {
		t.Fatalf("generate token: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/me", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	if headerApp != "" {
		req.Header.Set(HeaderAppID, headerApp)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

func TestAuthMiddlewareRejectsHeaderAppDifferentFromToken(t *testing.T) {
	skipWithoutRedis(t)
	appA := "11111111-1111-1111-1111-111111111111"
	appB := "22222222-2222-2222-2222-222222222222"

	for _, multiTenant := range []bool{true, false} {
		var reached uuid.UUID
		w := appIDTestRequest(t, appIDTestRouter(multiTenant, &reached), appA, appB)
		if w.Code != http.StatusForbidden {
			t.Fatalf("multiTenant=%v: want 403, got %d (%s)", multiTenant, w.Code, w.Body.String())
		}
		if reached != uuid.Nil {
			t.Fatalf("multiTenant=%v: handler must not run, saw app %s", multiTenant, reached)
		}
	}
}

func TestAuthMiddlewareSetsTokenAppAsContextAppID(t *testing.T) {
	skipWithoutRedis(t)
	appA := "11111111-1111-1111-1111-111111111111"

	var reached uuid.UUID
	w := appIDTestRequest(t, appIDTestRouter(true, &reached), appA, appA)
	if w.Code != http.StatusOK {
		t.Fatalf("want 200, got %d (%s)", w.Code, w.Body.String())
	}
	if reached.String() != appA {
		t.Fatalf("context app id = %s, want %s", reached, appA)
	}
}

func TestAuthMiddlewareSingleTenantNoHeaderUsesTokenApp(t *testing.T) {
	skipWithoutRedis(t)
	appB := "22222222-2222-2222-2222-222222222222"

	var reached uuid.UUID
	w := appIDTestRequest(t, appIDTestRouter(false, &reached), appB, "")
	if w.Code != http.StatusOK {
		t.Fatalf("want 200 when no X-App-ID was sent, got %d (%s)", w.Code, w.Body.String())
	}
	if reached.String() != appB {
		t.Fatalf("context app id = %s, want the token's app %s", reached, appB)
	}
}

// Consumers of app.AuthMiddleware() read the documented string key "appID"; it must carry
// the token's app, not nothing and not the header's.
func TestAuthMiddlewareKeepsDocumentedAppIDKey(t *testing.T) {
	skipWithoutRedis(t)
	appA := "11111111-1111-1111-1111-111111111111"
	r := gin.New()
	r.Use(AppIDMiddleware(false, "/admin-gui"))
	r.Use(AuthMiddleware())
	var got string
	r.GET("/me", func(c *gin.Context) {
		got = c.GetString("appID")
		c.Status(http.StatusOK)
	})
	if w := appIDTestRequest(t, r, appA, ""); w.Code != http.StatusOK {
		t.Fatalf("want 200, got %d (%s)", w.Code, w.Body.String())
	}
	if got != appA {
		t.Fatalf(`c.GetString("appID") = %q, want %q`, got, appA)
	}
}
