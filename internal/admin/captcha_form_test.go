package admin

import (
	"testing"

	"github.com/MrF1ow/go-core/pkg/models"
)

func ptr[T any](v T) *T { return &v }

func TestCaptchaFormEnabled(t *testing.T) {
	cases := []struct {
		name string
		app  *models.Application
		want bool
	}{
		{"no override: box starts checked so entering keys turns it on", &models.Application{}, true},
		{"enabled but no secret: shows what login does (off)", &models.Application{
			BfCaptchaEnabled: ptr(true), BfCaptchaSiteKey: ptr("site")}, false},
		{"both keys, enabled unset: on", &models.Application{
			BfCaptchaSiteKey: ptr("site"), BfCaptchaSecretKey: ptr("secret")}, true},
		{"both keys, explicitly off: off", &models.Application{
			BfCaptchaEnabled: ptr(false), BfCaptchaSiteKey: ptr("site"), BfCaptchaSecretKey: ptr("secret")}, false},
		{"threshold-only override without keys: off", &models.Application{BfCaptchaThreshold: ptr(5)}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := captchaFormEnabled(tc.app); got != tc.want {
				t.Errorf("captchaFormEnabled = %v, want %v", got, tc.want)
			}
		})
	}
}
