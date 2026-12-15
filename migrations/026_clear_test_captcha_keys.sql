-- Migration: Clear Google's always-pass reCAPTCHA test site key from applications.
-- Depends on: 001_tenants_and_apps
--
-- The admin GUI used to pre-fill this public test key and save it into bf_captcha_site_key.
-- CAPTCHA is now off until an app has its own keys, and an app that adds only a real secret
-- key must not pick up the test site key.

UPDATE applications
SET bf_captcha_site_key = NULL
WHERE bf_captcha_site_key = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
