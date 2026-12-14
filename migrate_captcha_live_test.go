package core

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const googleTestSiteKey = "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI"

// TestClearTestCaptchaKeysMigrationLive runs the clean-up migration against rows written the way
// the old admin GUI wrote them: Google's always-pass site key must go, an app's own key must stay.
func TestClearTestCaptchaKeysMigrationLive(t *testing.T) {
	ctx := context.Background()
	admin := liveMigrateConn(t, envOrDefault("DB_NAME", "auth_test"))
	t.Cleanup(func() {
		if err := admin.Close(context.Background()); err != nil {
			t.Logf("close admin connection: %v", err)
		}
	})

	dbName := "migrate_captcha_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Skipf("cannot create a scratch database: %v", err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)"); err != nil {
			t.Logf("drop scratch database %s: %v", dbName, err)
		}
	})

	pool, err := pgxpool.New(ctx, liveMigrateDSN(dbName))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err := RunCoreMigrations(ctx, pool); err != nil {
		t.Fatal(err)
	}

	var tenantID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT tenant_id FROM applications LIMIT 1`).Scan(&tenantID); err != nil {
		t.Fatal(err)
	}
	legacy, own := uuid.New(), uuid.New()
	for id, key := range map[uuid.UUID]string{legacy: googleTestSiteKey, own: "my-own-site-key"} {
		if _, err := pool.Exec(ctx,
			`INSERT INTO applications (id, tenant_id, name, bf_captcha_site_key) VALUES ($1, $2, $3, $4)`,
			id, tenantID, "captcha-"+id.String(), key); err != nil {
			t.Fatal(err)
		}
	}

	sqlText, err := os.ReadFile("migrations/026_clear_test_captcha_keys.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, string(sqlText)); err != nil {
		t.Fatal(err)
	}

	var legacyKey, ownKey *string
	if err := pool.QueryRow(ctx, `SELECT bf_captcha_site_key FROM applications WHERE id = $1`, legacy).Scan(&legacyKey); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT bf_captcha_site_key FROM applications WHERE id = $1`, own).Scan(&ownKey); err != nil {
		t.Fatal(err)
	}
	if legacyKey != nil {
		t.Errorf("legacy test site key = %q, want NULL", *legacyKey)
	}
	if ownKey == nil || *ownKey != "my-own-site-key" {
		t.Errorf("app's own site key = %v, want it kept", ownKey)
	}
}
