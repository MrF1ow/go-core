package webhook

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestRegisterEndpointRejectsUnsafeURLs(t *testing.T) {
	svc := &Service{} // validation fails before the repository is touched

	cases := map[string]string{
		"plain http":        "http://example.com/hook",
		"no scheme":         "example.com/hook",
		"ftp":               "ftp://example.com/hook",
		"no host":           "https:///hook",
		"credentials":       "https://user:pass@example.com/hook",
		"localhost":         "https://localhost/hook",
		"localhost suffix":  "https://api.localhost/hook",
		"loopback v4":       "https://127.0.0.1/hook",
		"loopback v4 port":  "https://127.0.0.1:8443/hook",
		"loopback v6":       "https://[::1]/hook",
		"unspecified":       "https://0.0.0.0/hook",
		"private 10/8":      "https://10.0.0.5/hook",
		"private 172.16/12": "https://172.16.0.1/hook",
		"private 192.168":   "https://192.168.1.10/hook",
		"link-local meta":   "https://169.254.169.254/latest/meta-data",
		"cgnat":             "https://100.64.0.1/hook",
		"unique-local v6":   "https://[fd00::1]/hook",
		"v4-mapped v6":      "https://[::ffff:127.0.0.1]/hook",
		"decimal ipv4":      "https://2130706433/hook",
		"hex ipv4":          "https://0x7f.1/hook",
		"octal ipv4":        "https://0177.0.0.1/hook",
		"short ipv4":        "https://127.1/hook",
		"zero":              "https://0/hook",
	}
	for name, u := range cases {
		t.Run(name, func(t *testing.T) {
			ep, secret, err := svc.RegisterEndpoint(uuid.New(), "user.registered", u)
			if err == nil {
				t.Fatalf("RegisterEndpoint(%q) accepted the URL", u)
			}
			if ep != nil || secret != "" {
				t.Fatalf("RegisterEndpoint(%q) returned an endpoint/secret alongside the error", u)
			}
		})
	}
}

func TestValidateEndpointURLAcceptsPublicHTTPS(t *testing.T) {
	for _, u := range []string{
		"https://example.com/hook",
		"https://hooks.example.com:8443/a/b?x=1",
		"https://93.184.216.34/hook",
		"https://[2606:2800:220:1:248:1893:25c8:1946]/hook",
	} {
		if err := validateEndpointURL(u); err != nil {
			t.Errorf("validateEndpointURL(%q) = %v, want nil", u, err)
		}
	}
}

func TestDeliveryClientRefusesLoopbackTargets(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	// A hostname that resolves to loopback must be refused at dial time too.
	target := strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)
	for _, u := range []string{srv.URL, target} {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, u, nil)
		if err != nil {
			t.Fatalf("build request: %v", err)
		}
		resp, err := deliveryClient.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			t.Fatalf("deliveryClient reached loopback target %s", u)
		}
	}
}

func TestValidateEndpointURLAcceptsHostnamesWithNumbers(t *testing.T) {
	for _, u := range []string{
		"https://hooks2.example.com/hook",
		"https://1.example.com/hook",
		"https://api.v1.example.co/hook",
		"https://123abc.example.com/hook",
	} {
		if err := validateEndpointURL(u); err != nil {
			t.Errorf("validateEndpointURL(%q) = %v, want nil", u, err)
		}
	}
}
