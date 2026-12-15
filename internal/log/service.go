package log

import (
	"context"
	cryptorand "crypto/rand"
	"encoding/binary"
	"encoding/json"
	"log"
	"time"

	"github.com/MrF1ow/go-core/internal/config"
	"github.com/MrF1ow/go-core/internal/sqlcgen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Event types constants for consistency
const (
	EventLogin                 = "LOGIN"
	EventLogout                = "LOGOUT"
	EventRegister              = "REGISTER"
	EventPasswordChange        = "PASSWORD_CHANGE"
	EventPasswordReset         = "PASSWORD_RESET"
	EventEmailVerify           = "EMAIL_VERIFY"
	EventEmailChange           = "EMAIL_CHANGE"
	Event2FAEnable             = "2FA_ENABLE"
	Event2FADisable            = "2FA_DISABLE"
	Event2FALogin              = "2FA_LOGIN"
	EventTokenRefresh          = "TOKEN_REFRESH"
	EventSocialLogin           = "SOCIAL_LOGIN"
	EventSocialAccountLinked   = "SOCIAL_ACCOUNT_LINKED"
	EventSocialAccountUnlinked = "SOCIAL_ACCOUNT_UNLINKED"
	EventProfileAccess         = "PROFILE_ACCESS"
	EventProfileUpdate         = "PROFILE_UPDATE"
	EventAccountDeletion       = "ACCOUNT_DELETION"
	EventRecoveryCodeUsed      = "RECOVERY_CODE_USED"
	EventRecoveryCodeGen       = "RECOVERY_CODE_GENERATE"
	EventEmailVerifyResend     = "EMAIL_VERIFY_RESEND"
	EventPasskeyRegister       = "PASSKEY_REGISTER"
	EventPasskeyDelete         = "PASSKEY_DELETE"
	EventPasskeyLogin          = "PASSKEY_LOGIN"
	EventMagicLinkRequested    = "MAGIC_LINK_REQUESTED"
	EventMagicLinkLogin        = "MAGIC_LINK_LOGIN"
	EventMagicLinkFailed       = "MAGIC_LINK_FAILED"
	EventOIDCLogin             = "OIDC_LOGIN"
	EventLoginFailed           = "LOGIN_FAILED"
	EventBruteForceDetected    = "BRUTE_FORCE_DETECTED"
	EventIPBlocked             = "IP_BLOCKED"
	EventAccountLocked         = "ACCOUNT_LOCKED"
	EventAccountUnlocked       = "ACCOUNT_UNLOCKED"
)

// AnomalyCallback is invoked asynchronously after an anomaly is detected and logged.
// It receives the anomaly result and context so the caller (typically main.go) can
// wire it to the email service for sending notifications without creating an import cycle.
type AnomalyCallback func(appID, userID uuid.UUID, email string, result AnomalyResult)

// LogEntry represents a log entry to be processed
type LogEntry struct {
	AppID     uuid.UUID
	UserID    uuid.UUID
	EventType string
	IPAddress string
	UserAgent string
	Details   map[string]interface{}
	Timestamp time.Time
	IsAnomaly bool
	Severity  string // "low", "medium", "high", "critical" — from anomaly detection
}

// Service handles asynchronous activity logging
type Service struct {
	pool            *pgxpool.Pool
	queries         *sqlcgen.Queries
	logChannel      chan LogEntry
	ctx             context.Context
	cancel          context.CancelFunc
	anomalyDetector *AnomalyDetector
	anomalyCallback AnomalyCallback
}

var serviceInstance *Service

// InitializeLogService initializes the global log service.
// The pool parameter is used for writing log entries.
// The anomalyDetector may be nil (anomaly detection will be skipped).
func InitializeLogService(pool *pgxpool.Pool, anomalyDetector *AnomalyDetector) *Service {
	if serviceInstance != nil {
		return serviceInstance
	}

	ctx, cancel := context.WithCancel(context.Background())

	serviceInstance = &Service{
		pool:            pool,
		queries:         sqlcgen.New(pool),
		logChannel:      make(chan LogEntry, 1000), // Buffer for 1000 log entries
		ctx:             ctx,
		cancel:          cancel,
		anomalyDetector: anomalyDetector,
	}

	// Start the background worker
	go serviceInstance.worker()

	return serviceInstance
}

// GetLogService returns the singleton log service instance
func GetLogService() *Service {
	if serviceInstance == nil {
		log.Println("Warning: GetLogService called before InitializeLogService; returning nil-safe instance")
		return InitializeLogService(nil, nil)
	}
	return serviceInstance
}

// SetAnomalyCallback sets the callback function invoked when an anomaly is detected.
// This should be called from main.go after wiring up the email service.
func (s *Service) SetAnomalyCallback(cb AnomalyCallback) {
	s.anomalyCallback = cb
}

// dropSampled reports whether this event is omitted for the configured rate.
// rnd is in [0, 1). A rate of 1 or more keeps every event.
func dropSampled(rate, rnd float64) bool {
	return rate < 1.0 && rnd > rate
}

// samplingUnit returns a value in [0, 1) from crypto/rand.
// A read error returns 0 so the event is kept.
func samplingUnit() float64 {
	var buf [8]byte
	if _, err := cryptorand.Read(buf[:]); err != nil {
		log.Printf("activity log sampling: crypto/rand failed, keeping event: %v", err)
		return 0
	}
	n := binary.BigEndian.Uint64(buf[:]) >> 11
	return float64(n) / (1 << 53)
}

// LogActivity logs a user activity asynchronously with smart filtering.
// Events with a nil userID are silently dropped because activity_logs
// requires a valid FK reference into the users table.
func (s *Service) LogActivity(appID, userID uuid.UUID, eventType, ipAddress, userAgent string, details map[string]interface{}) {
	if userID == uuid.Nil {
		return
	}
	// Get logging configuration
	cfg := config.GetLoggingConfig()

	// Check if event is enabled
	if !cfg.IsEventEnabled(eventType) {
		return
	}

	samplingRate := cfg.GetSamplingRate(eventType)
	if samplingRate < 1.0 && dropSampled(samplingRate, samplingUnit()) {
		return
	}

	// For informational events with anomaly detection enabled, check for anomalies
	isAnomaly := false
	severity := ""
	if cfg.AnomalyDetection.Enabled && s.anomalyDetector != nil {
		cfgSeverity := cfg.GetEventSeverity(eventType)
		if cfgSeverity == config.SeverityInformational {
			ctx := UserContext{
				UserID:    userID,
				AppID:     appID,
				IPAddress: ipAddress,
				UserAgent: userAgent,
				Timestamp: time.Now().UTC(),
			}
			anomalyCfg := AnomalyConfig{
				Enabled:                cfg.AnomalyDetection.Enabled,
				LogOnNewIP:             cfg.AnomalyDetection.LogOnNewIP,
				LogOnNewUserAgent:      cfg.AnomalyDetection.LogOnNewUserAgent,
				LogOnGeographicChange:  cfg.AnomalyDetection.LogOnGeographicChange,
				LogOnUnusualTimeAccess: cfg.AnomalyDetection.LogOnUnusualTimeAccess,
				SessionWindow:          cfg.AnomalyDetection.SessionWindow,
				BruteForceEnabled:      cfg.AnomalyDetection.BruteForceEnabled,
				BruteForceThreshold:    cfg.AnomalyDetection.BruteForceThreshold,
				BruteForceWindow:       cfg.AnomalyDetection.BruteForceWindow,
				NotifyOnBruteForce:     cfg.AnomalyDetection.NotifyOnBruteForce,
				NotifyOnNewDevice:      cfg.AnomalyDetection.NotifyOnNewDevice,
				NotifyOnGeoChange:      cfg.AnomalyDetection.NotifyOnGeoChange,
				NotificationCooldown:   cfg.AnomalyDetection.NotificationCooldown,
			}
			result := s.anomalyDetector.DetectAnomaly(ctx, anomalyCfg)

			// If no anomaly detected and this is informational, skip logging
			if !result.ShouldLog {
				return
			}

			isAnomaly = result.IsAnomaly
			severity = result.Severity
			if isAnomaly && details == nil {
				details = make(map[string]interface{})
			}
			if isAnomaly {
				details["anomaly_reasons"] = result.Reasons
			}
		}
	}

	logEntry := LogEntry{
		AppID:     appID,
		UserID:    userID,
		EventType: eventType,
		IPAddress: ipAddress,
		UserAgent: userAgent,
		Details:   details,
		Timestamp: time.Now().UTC(),
		IsAnomaly: isAnomaly,
		Severity:  severity,
	}

	// Non-blocking send to channel
	select {
	case s.logChannel <- logEntry:
		// Successfully queued
	default:
		// Channel is full, log the error but don't block the main request
		log.Printf("Warning: Activity log channel is full, dropping log entry for user %s, event %s", userID, eventType)
	}
}

// LogActivityWithAnomalyResult logs a user activity with a pre-computed anomaly result.
// This is used by login handlers that run anomaly detection themselves and want
// to trigger notification callbacks.
func (s *Service) LogActivityWithAnomalyResult(appID, userID uuid.UUID, email, eventType, ipAddress, userAgent string, details map[string]interface{}, anomalyResult *AnomalyResult) {
	if userID == uuid.Nil {
		return
	}
	if details == nil {
		details = make(map[string]interface{})
	}

	isAnomaly := false
	severity := ""
	if anomalyResult != nil && anomalyResult.IsAnomaly {
		isAnomaly = true
		severity = anomalyResult.Severity
		details["anomaly_reasons"] = anomalyResult.Reasons
	}

	logEntry := LogEntry{
		AppID:     appID,
		UserID:    userID,
		EventType: eventType,
		IPAddress: ipAddress,
		UserAgent: userAgent,
		Details:   details,
		Timestamp: time.Now().UTC(),
		IsAnomaly: isAnomaly,
		Severity:  severity,
	}

	// Non-blocking send to channel
	select {
	case s.logChannel <- logEntry:
		// Successfully queued
	default:
		log.Printf("Warning: Activity log channel is full, dropping log entry for user %s, event %s", userID, eventType)
	}

	// Fire anomaly callback if applicable
	if anomalyResult != nil && anomalyResult.NotifyUser && s.anomalyCallback != nil {
		// Run callback asynchronously so it doesn't block the caller
		go s.anomalyCallback(appID, userID, email, *anomalyResult)
	}
}

// worker processes log entries from the channel
func (s *Service) worker() {
	for {
		select {
		case <-s.ctx.Done():
			// Service is shutting down
			log.Println("Activity log service shutting down...")
			return
		case entry := <-s.logChannel:
			s.processLogEntry(entry)
		}
	}
}

// processLogEntry writes a single log entry to the database with retry logic
func (s *Service) processLogEntry(entry LogEntry) {
	if s.pool == nil {
		log.Printf("Warning: Cannot process log entry, database pool is nil")
		return
	}

	const maxRetries = 3
	const retryDelay = time.Second * 2

	var detailsJSON []byte
	if entry.Details != nil {
		jsonBytes, err := json.Marshal(entry.Details)
		if err != nil {
			log.Printf("Error marshaling log details for user %s, event %s: %v", entry.UserID, entry.EventType, err)
			// Create empty JSON object if marshaling fails
			detailsJSON = []byte("{}")
		} else {
			detailsJSON = jsonBytes
		}
	} else {
		detailsJSON = []byte("{}")
	}

	// Get logging configuration for severity and retention
	cfg := config.GetLoggingConfig()
	cfgSeverity := cfg.GetEventSeverity(entry.EventType)
	retentionDays := cfg.GetRetentionDays(cfgSeverity)

	// Calculate expiration time
	expiresAt := entry.Timestamp.AddDate(0, 0, retentionDays)

	// Use the anomaly severity if available, otherwise use the config severity.
	// Anomaly detection uses an internal scale ("low", "medium", "high", "critical")
	// which must be mapped to the DB-level values enforced by chk_activity_logs_severity
	// ("INFORMATIONAL", "IMPORTANT", "CRITICAL") before writing.
	logSeverity := string(cfgSeverity)
	if entry.Severity != "" {
		logSeverity = mapAnomalySeverityToDBSeverity(entry.Severity, cfgSeverity)
	}

	params := sqlcgen.CreateActivityLogParams{
		AppID:     entry.AppID,
		UserID:    entry.UserID,
		EventType: entry.EventType,
		Timestamp: entry.Timestamp,
		IpAddress: entry.IPAddress,
		UserAgent: entry.UserAgent,
		Details:   detailsJSON,
		Severity:  logSeverity,
		ExpiresAt: pgtype.Timestamptz{Time: expiresAt, Valid: true},
		IsAnomaly: entry.IsAnomaly,
	}

	var lastErr error
	for attempt := 1; attempt <= maxRetries; attempt++ {
		err := s.queries.CreateActivityLog(context.Background(), params)
		if err == nil {
			// Successfully logged
			return
		}

		lastErr = err
		log.Printf("Attempt %d/%d failed to log activity for user %s, event %s: %v",
			attempt, maxRetries, entry.UserID, entry.EventType, err)

		if attempt < maxRetries {
			// Wait before retry
			time.Sleep(retryDelay * time.Duration(attempt))
		}
	}

	// All retries failed, log the final error
	log.Printf("Failed to log activity after %d attempts for user %s, event %s: %v",
		maxRetries, entry.UserID, entry.EventType, lastErr)
}

// mapAnomalySeverityToDBSeverity translates the anomaly detector's internal severity
// scale ("low", "medium", "high", "critical") to the values accepted by the
// chk_activity_logs_severity DB constraint ("INFORMATIONAL", "IMPORTANT", "CRITICAL").
// If the anomaly severity is unrecognised, the event-config severity is returned.
func mapAnomalySeverityToDBSeverity(anomalySeverity string, fallback config.EventSeverity) string {
	switch anomalySeverity {
	case "low":
		return string(config.SeverityInformational)
	case "medium", "high":
		return string(config.SeverityImportant)
	case "critical":
		return string(config.SeverityCritical)
	default:
		return string(fallback)
	}
}

// Shutdown gracefully shuts down the log service
func (s *Service) Shutdown() {
	if s.cancel != nil {
		s.cancel()
	}

	// Process remaining entries in the channel with a timeout
	timeout := time.After(10 * time.Second)
	for {
		select {
		case entry := <-s.logChannel:
			s.processLogEntry(entry)
		case <-timeout:
			log.Println("Activity log service shutdown timeout reached")
			return
		default:
			// Channel is empty
			log.Println("Activity log service shutdown complete")
			return
		}
	}
}

// Helper functions for common logging scenarios

// LogLogin logs a successful login event
func LogLogin(appID, userID uuid.UUID, ipAddress, userAgent string, details map[string]interface{}) {
	GetLogService().LogActivity(appID, userID, EventLogin, ipAddress, userAgent, details)
}

// LogLoginFailed logs a failed login attempt for an identified user.
// When userID is uuid.Nil (user not found), the event is silently dropped
// because activity_logs requires a valid user FK reference.
func LogLoginFailed(appID, userID uuid.UUID, ipAddress, userAgent string, details map[string]interface{}) {
	GetLogService().LogActivity(appID, userID, EventLoginFailed, ipAddress, userAgent, details)
}

// LogBruteForceDetected logs a brute-force detection event
func LogBruteForceDetected(appID, userID uuid.UUID, ipAddress, userAgent string, details map[string]interface{}) {
	GetLogService().LogActivity(appID, userID, EventBruteForceDetected, ipAddress, userAgent, details)
}

// LogIPBlocked logs when access is denied due to an IP rule
func LogIPBlocked(appID uuid.UUID, ipAddress, userAgent string, details map[string]interface{}) {
	GetLogService().LogActivity(appID, uuid.Nil, EventIPBlocked, ipAddress, userAgent, details)
}

// LogLogout logs a logout event
func LogLogout(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventLogout, ipAddress, userAgent, nil)
}

// LogRegister logs a user registration event
func LogRegister(appID, userID uuid.UUID, ipAddress, userAgent string, email string) {
	details := map[string]interface{}{
		"email": email,
	}
	GetLogService().LogActivity(appID, userID, EventRegister, ipAddress, userAgent, details)
}

// LogPasswordChange logs a password change event
func LogPasswordChange(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventPasswordChange, ipAddress, userAgent, nil)
}

// LogPasswordReset logs a password reset event
func LogPasswordReset(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventPasswordReset, ipAddress, userAgent, nil)
}

// LogEmailVerify logs an email verification event
func LogEmailVerify(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventEmailVerify, ipAddress, userAgent, nil)
}

// LogEmailVerifyResend logs a resend verification email event
func LogEmailVerifyResend(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventEmailVerifyResend, ipAddress, userAgent, nil)
}

// Log2FAEnable logs a 2FA enable event
func Log2FAEnable(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, Event2FAEnable, ipAddress, userAgent, nil)
}

// Log2FADisable logs a 2FA disable event
func Log2FADisable(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, Event2FADisable, ipAddress, userAgent, nil)
}

// Log2FALogin logs a successful 2FA login event
func Log2FALogin(appID, userID uuid.UUID, ipAddress, userAgent string, method string) {
	details := map[string]interface{}{
		"method": method, // "totp" or "recovery_code"
	}
	GetLogService().LogActivity(appID, userID, Event2FALogin, ipAddress, userAgent, details)
}

// LogTokenRefresh logs a token refresh event
func LogTokenRefresh(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventTokenRefresh, ipAddress, userAgent, nil)
}

// LogSocialLogin logs a social login event
func LogSocialLogin(appID, userID uuid.UUID, ipAddress, userAgent string, provider string) {
	details := map[string]interface{}{
		"provider": provider,
	}
	GetLogService().LogActivity(appID, userID, EventSocialLogin, ipAddress, userAgent, details)
}

// LogProfileAccess logs profile access (optional, for high-security environments)
func LogProfileAccess(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventProfileAccess, ipAddress, userAgent, nil)
}

// LogRecoveryCodeUsed logs when a recovery code is used
func LogRecoveryCodeUsed(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventRecoveryCodeUsed, ipAddress, userAgent, nil)
}

// LogRecoveryCodeGenerate logs when new recovery codes are generated
func LogRecoveryCodeGenerate(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventRecoveryCodeGen, ipAddress, userAgent, nil)
}

// LogEmailChange logs an email change event
func LogEmailChange(appID, userID uuid.UUID, ipAddress, userAgent string, details map[string]interface{}) {
	GetLogService().LogActivity(appID, userID, EventEmailChange, ipAddress, userAgent, details)
}

// LogProfileUpdate logs a profile update event
func LogProfileUpdate(appID, userID uuid.UUID, ipAddress, userAgent string, details map[string]interface{}) {
	GetLogService().LogActivity(appID, userID, EventProfileUpdate, ipAddress, userAgent, details)
}

// LogAccountDeletion logs an account deletion event
func LogAccountDeletion(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventAccountDeletion, ipAddress, userAgent, nil)
}

// LogSocialAccountLinked logs when a social account is linked to a user's profile
func LogSocialAccountLinked(appID, userID uuid.UUID, ipAddress, userAgent string, provider string) {
	details := map[string]interface{}{
		"provider": provider,
	}
	GetLogService().LogActivity(appID, userID, EventSocialAccountLinked, ipAddress, userAgent, details)
}

// LogSocialAccountUnlinked logs when a social account is unlinked from a user's profile
func LogSocialAccountUnlinked(appID, userID uuid.UUID, ipAddress, userAgent string, socialAccountID string) {
	details := map[string]interface{}{
		"social_account_id": socialAccountID,
	}
	GetLogService().LogActivity(appID, userID, EventSocialAccountUnlinked, ipAddress, userAgent, details)
}

// LogPasskeyRegister logs when a user registers a new passkey
func LogPasskeyRegister(appID, userID uuid.UUID, ipAddress, userAgent string, passkeyName string) {
	details := map[string]interface{}{
		"passkey_name": passkeyName,
	}
	GetLogService().LogActivity(appID, userID, EventPasskeyRegister, ipAddress, userAgent, details)
}

// LogPasskeyDelete logs when a user deletes a passkey
func LogPasskeyDelete(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventPasskeyDelete, ipAddress, userAgent, nil)
}

// LogPasskeyLogin logs a successful passwordless login via passkey
func LogPasskeyLogin(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventPasskeyLogin, ipAddress, userAgent, nil)
}

// LogMagicLinkRequested logs when a magic link login is requested
func LogMagicLinkRequested(appID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, uuid.Nil, EventMagicLinkRequested, ipAddress, userAgent, nil)
}

// LogMagicLinkLogin logs a successful magic link login
func LogMagicLinkLogin(appID, userID uuid.UUID, ipAddress, userAgent string) {
	GetLogService().LogActivity(appID, userID, EventMagicLinkLogin, ipAddress, userAgent, nil)
}

// LogMagicLinkFailed logs a failed magic link verification attempt
func LogMagicLinkFailed(appID uuid.UUID, ipAddress, userAgent string, reason string) {
	details := map[string]interface{}{
		"reason": reason,
	}
	GetLogService().LogActivity(appID, uuid.Nil, EventMagicLinkFailed, ipAddress, userAgent, details)
}

// LogOIDCLogin logs a successful login completed via the OIDC authorization_code grant
func LogOIDCLogin(appID, userID uuid.UUID, ipAddress, userAgent string, clientID string) {
	details := map[string]interface{}{
		"client_id": clientID,
	}
	GetLogService().LogActivity(appID, userID, EventOIDCLogin, ipAddress, userAgent, details)
}

// LogAccountLocked logs when a user account is locked due to repeated failed login attempts
func LogAccountLocked(appID, userID uuid.UUID, ipAddress, userAgent string, details map[string]interface{}) {
	GetLogService().LogActivity(appID, userID, EventAccountLocked, ipAddress, userAgent, details)
}

// LogAccountUnlocked logs when a user account is unlocked (by admin or auto-expiry)
func LogAccountUnlocked(appID, userID uuid.UUID, ipAddress, userAgent string, details map[string]interface{}) {
	GetLogService().LogActivity(appID, userID, EventAccountUnlocked, ipAddress, userAgent, details)
}
