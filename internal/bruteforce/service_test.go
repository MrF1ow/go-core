package bruteforce

import (
	"testing"

	"github.com/MrF1ow/go-core/pkg/models"
)

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }

func TestResolveConfigCaptchaDisabledByDefault(t *testing.T) {
	cfg := ResolveConfig(nil)
	if cfg.CaptchaEnabled {
		t.Errorf("CaptchaEnabled = true for nil app, want false")
	}
	if cfg.CaptchaSiteKey != "" || cfg.CaptchaSecretKey != "" {
		t.Errorf("default captcha keys = %q / %q, want empty", cfg.CaptchaSiteKey, cfg.CaptchaSecretKey)
	}
}

func TestResolveConfigCaptchaDisabledForAppWithNullColumns(t *testing.T) {
	cfg := ResolveConfig(&models.Application{})
	if cfg.CaptchaEnabled {
		t.Errorf("CaptchaEnabled = true for app with NULL captcha columns, want false")
	}
	if cfg.CaptchaSiteKey != "" || cfg.CaptchaSecretKey != "" {
		t.Errorf("captcha keys = %q / %q, want empty", cfg.CaptchaSiteKey, cfg.CaptchaSecretKey)
	}
}

func TestResolveConfigCaptchaEnabledWithoutKeysStaysDisabled(t *testing.T) {
	cfg := ResolveConfig(&models.Application{BfCaptchaEnabled: boolPtr(true)})
	if cfg.CaptchaEnabled {
		t.Errorf("CaptchaEnabled = true with no keys, want false")
	}
}

func TestResolveConfigCaptchaUsesAppKeys(t *testing.T) {
	cfg := ResolveConfig(&models.Application{
		BfCaptchaSiteKey:   strPtr("site"),
		BfCaptchaSecretKey: strPtr("secret"),
	})
	if !cfg.CaptchaEnabled || cfg.CaptchaSiteKey != "site" || cfg.CaptchaSecretKey != "secret" {
		t.Errorf("got enabled=%v site=%q secret=%q, want enabled with app keys",
			cfg.CaptchaEnabled, cfg.CaptchaSiteKey, cfg.CaptchaSecretKey)
	}
}

func TestResolveConfigCaptchaExplicitlyOffWithKeys(t *testing.T) {
	cfg := ResolveConfig(&models.Application{
		BfCaptchaEnabled:   boolPtr(false),
		BfCaptchaSiteKey:   strPtr("site"),
		BfCaptchaSecretKey: strPtr("secret"),
	})
	if cfg.CaptchaEnabled {
		t.Errorf("CaptchaEnabled = true although app set it to false")
	}
}
