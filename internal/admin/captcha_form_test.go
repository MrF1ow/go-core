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
		{"stored true without keys keeps the box checked, so saving keeps true", &models.Application{
			BfCaptchaEnabled: ptr(true), BfCaptchaSiteKey: ptr("site")}, true},
		{"threshold-only override keeps the box checked", &models.Application{BfCaptchaThreshold: ptr(5)}, true},
		{"explicitly off stays off", &models.Application{
			BfCaptchaEnabled: ptr(false), BfCaptchaSiteKey: ptr("site"), BfCaptchaSecretKey: ptr("secret")}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := captchaFormEnabled(tc.app); got != tc.want {
				t.Errorf("captchaFormEnabled = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestCaptchaOffAtLogin(t *testing.T) {
	cases := []struct {
		name string
		app  *models.Application
		want bool
	}{
		{"no override: nothing to warn about", &models.Application{}, false},
		{"enabled but no secret: login has it off", &models.Application{
			BfCaptchaEnabled: ptr(true), BfCaptchaSiteKey: ptr("site")}, true},
		{"both keys: on at login", &models.Application{
			BfCaptchaSiteKey: ptr("site"), BfCaptchaSecretKey: ptr("secret")}, false},
		{"both keys but switched off: off at login", &models.Application{
			BfCaptchaEnabled: ptr(false), BfCaptchaSiteKey: ptr("site"), BfCaptchaSecretKey: ptr("secret")}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := captchaOffAtLogin(tc.app); got != tc.want {
				t.Errorf("captchaOffAtLogin = %v, want %v", got, tc.want)
			}
		})
	}
}
