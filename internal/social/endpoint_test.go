package social

import (
	"testing"

	"golang.org/x/oauth2/github"
)

func TestGitHubOAuthEndpoint(t *testing.T) {
	if github.Endpoint.AuthURL != "https://github.com/login/oauth/authorize" {
		t.Fatalf("AuthURL = %s", github.Endpoint.AuthURL)
	}
	if github.Endpoint.TokenURL != "https://github.com/login/oauth/access_token" {
		t.Fatalf("TokenURL = %s", github.Endpoint.TokenURL)
	}
}
