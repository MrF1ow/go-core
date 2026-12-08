---
name: go-core-test
description: How to run, test and verify go-core safely - start it, the fast and full checks, every surface a change shows up on, and what not to touch. Use before running, testing or verifying go-core, or a change to it.
watches:
  - Makefile
  - .github/workflows/ci.yml
  - docker-compose.yml
  - .env.example
  - .gosec.json
  - .golangci.yml
updated: "ae739d45ca2e7cd2b27a4fa240174350bcb9c78c"
---

# Run, test and verify go-core

go-core is a Go module (library). `cmd/api` is a reference server that builds a `core.Config` from env vars and calls `app.New()`.

## Run it
- Install: `go mod download`
- Start: `go run ./cmd/api` (port from `PORT`, default 8080; set `PORT=<free port>` to avoid clashes). Needs PostgreSQL; Redis is optional (in-memory cache when unset).
- Env: `cmd/api` loads `.env` via godotenv. Use `.env.example` for safe local values; never read or print the real `.env`.
- Services: `make docker-dev` starts Postgres 15 (host port 5433) and Redis 7 (6379) from `docker-compose.yml`; `make docker-down` stops them.
- Seed data: `make migrate-up` (`go run ./cmd/migrate`, embedded migrations); admin user via `make setup-admin`.

## Test it
- Fast, changed files only: none (no `check_changed`). One test: `go test -count=1 -run '^TestName$' ./internal/<pkg>`
- Full suite: `go test -count=1 ./...` (~30 s; packages needing Redis/DB skip themselves). Plus `test -z "$(gofmt -l .)"`, `go vet ./...` (~15 s), `go build ./...`.
- Race: `go test -race -count=1 ./...` (~2.5 min).
- Integration (public API, needs Postgres; not run when this was written): `DB_HOST=localhost DB_PORT=<port> DB_NAME=auth_test go test -v -tags=integration -race ./app/...`. Defaults to `localhost:5432`, user/pass `postgres`, db `auth_test`; in-memory cache unless `REDIS_ADDR` is set.
- CI runs (`.github/workflows/ci.yml`): `go test -v -race -coverprofile=coverage.out ./...` and the integration tests against Postgres 15 + Redis 7 services (ports 5435/6381), then gosec (`gosec -conf .gosec.json -exclude-dir=internal/sqlcgen ./...`) and `govulncheck ./...`. golangci-lint (`make lint`, v2 config in `.golangci.yml`, built with v2.15.0) is a flow check but not in CI.
- Local `golangci-lint`, `gosec` and `govulncheck` binaries were built with Go 1.26 and fail under the installed Go 1.27 (typecheck / "package without types" / "Loading packages failed" errors). Treat those as tooling failures, not code; CI still runs gosec and govulncheck.

## Verify on the real thing
- API: `curl -s -H 'X-App-ID: 00000000-0000-0000-0000-000000000001' http://localhost:$PORT/...` (header required when `Config.MultiTenant` is true). Endpoints: `docs/api-endpoints.md`; Swagger in `docs/` (`make swag-init` after handler changes).
- UI: admin GUI (HTMX, embedded from `web/`) under `AdminBasePath` (default `/gui`).
- Library consumers: `examples/basic/` must still build (`go build ./...` covers it); public surface is `app.New`, `NewWithDB`, `RegisterRoutes`, `AuthMiddleware`, `Close`.
- Jobs: background services start in `app.New` and stop in `Close()`; exercise them through the integration tests.

## Ways to hurt yourself
- `.env` may hold real SMTP, Twilio, OAuth and JWT secrets: never cat, copy or commit it; tests set `cfg.Email = nil` and no SMS config so nothing is sent.
- `make migrate-up` / `cmd/migrate` applies migrations to whatever `DB_*` points at: check the target first.
- Fixed ports: compose uses 5433 (Postgres) and 6379 (Redis); `cmd/api` defaults to 8080. Use other ports for anything you start.
- `make clean` deletes `bin/` and `tmp/`.
- `internal/sqlcgen/` is generated: edit `internal/queries/` and run `sqlc generate`.
- Never silence gosec (`#nosec`, `_ =`): fix the root cause (CLAUDE.md).

## Clean up
- Stop any `go run ./cmd/api` you started by its PID, never by name.
- Remove any Postgres/Redis container you started for tests by its container ID; `make docker-down` only if you ran `make docker-dev`.
