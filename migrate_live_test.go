package core

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// TestRunCoreMigrationsConcurrentLive starts several migration runs at once on
// one fresh database, the way parallel test packages or several replicas of a
// consumer do on boot. Every run must succeed and each migration must be
// recorded exactly once.
func TestRunCoreMigrationsConcurrentLive(t *testing.T) {
	ctx := context.Background()
	admin := liveMigrateConn(t, envOrDefault("DB_NAME", "auth_test"))
	// Cleanups run last-registered first: this one runs after the DROP
	// DATABASE cleanup below, so the drop still has an open connection.
	t.Cleanup(func() {
		if err := admin.Close(context.Background()); err != nil {
			t.Logf("close admin connection: %v", err)
		}
	})

	dbName := "migrate_race_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Skipf("cannot create a scratch database: %v", err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)"); err != nil {
			t.Logf("drop scratch database %s: %v", dbName, err)
		}
	})

	const runners = 4
	pools := make([]*pgxpool.Pool, runners)
	for i := range pools {
		pool, err := pgxpool.New(ctx, liveMigrateDSN(dbName))
		if err != nil {
			t.Fatal(err)
		}
		pools[i] = pool
	}
	defer func() {
		for _, p := range pools {
			p.Close()
		}
	}()

	start := make(chan struct{})
	errs := make([]error, runners)
	var wg sync.WaitGroup
	for i, pool := range pools {
		wg.Add(1)
		go func(i int, pool *pgxpool.Pool) {
			defer wg.Done()
			<-start
			errs[i] = RunCoreMigrations(ctx, pool)
		}(i, pool)
	}
	close(start)
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Errorf("runner %d: %v", i, err)
		}
	}

	var recorded, distinct int
	if err := pools[0].QueryRow(ctx, "SELECT COUNT(*), COUNT(DISTINCT version) FROM schema_migrations").Scan(&recorded, &distinct); err != nil {
		t.Fatal(err)
	}
	if recorded != distinct || recorded == 0 {
		t.Fatalf("schema_migrations has %d rows for %d versions", recorded, distinct)
	}
}

func liveMigrateConn(t *testing.T, dbName string) *pgx.Conn {
	t.Helper()
	conn, err := pgx.Connect(context.Background(), liveMigrateDSN(dbName))
	if err != nil {
		t.Skipf("no database: %v", err)
	}
	return conn
}

func liveMigrateDSN(dbName string) string {
	return fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOrDefault("DB_USER", "postgres"),
		envOrDefault("DB_PASSWORD", "postgres"),
		envOrDefault("DB_HOST", "localhost"),
		envOrDefault("DB_PORT", "5432"),
		dbName)
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
