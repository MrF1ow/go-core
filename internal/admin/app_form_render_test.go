package admin

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/MrF1ow/go-core/web"
)

func formTestEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// TestAppCreateFormRendersWholeForm guards the shared app_form partial: a field the template
// reads but the create form's data lacks makes html/template stop mid-page, so the response
// is still 200 but ends before the CAPTCHA section and the submit button.
func TestAppCreateFormRendersWholeForm(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dsn := fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		formTestEnv("DB_USER", "postgres"), formTestEnv("DB_PASSWORD", "postgres"),
		formTestEnv("DB_HOST", "localhost"), formTestEnv("DB_PORT", "5432"), formTestEnv("DB_NAME", "auth_test"))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Skipf("no database: %v", err)
	}
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("no database: %v", err)
	}

	renderer, err := web.NewRenderer("/gui")
	if err != nil {
		t.Fatal(err)
	}
	h := &GUIHandler{BasePath: "/gui", Repo: NewRepository(pool)}
	r := gin.New()
	r.HTMLRender = renderer
	r.GET("/gui/applications/new", h.AppCreateForm)

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/gui/applications/new", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	body := rec.Body.String()
	for _, want := range []string{"bfCaptchaEnabled", `type="submit"`} {
		if !strings.Contains(body, want) {
			t.Errorf("create form is cut off: %q missing from %d bytes", want, len(body))
		}
	}
}
