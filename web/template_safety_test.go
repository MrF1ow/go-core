package web

import (
	"encoding/json"
	"html/template"
	"strings"
	"testing"
)

func TestToJSON_PlainStringUnchanged(t *testing.T) {
	r := rendererWithFuncs(t)
	fn := r.funcMap["toJSON"].(func(interface{}) template.JS)
	got := string(fn("hello"))
	if got != `"hello"` {
		t.Fatalf("toJSON plain = %s", got)
	}
}

func TestToJSON_EscapesScriptDelimiter(t *testing.T) {
	r := rendererWithFuncs(t)
	fn := r.funcMap["toJSON"].(func(interface{}) template.JS)
	in := `</script><script>alert(1)</script>`
	got := string(fn(in))
	if strings.Contains(got, "<") || strings.Contains(got, ">") {
		t.Fatalf("toJSON leaked markup: %s", got)
	}
	var out string
	if err := json.Unmarshal([]byte(got), &out); err != nil {
		t.Fatal(err)
	}
	if out != in {
		t.Fatalf("round trip %q", out)
	}
}

func TestSafeURL_AllowsPNGDataURIOnly(t *testing.T) {
	r := rendererWithFuncs(t)
	fn := r.funcMap["safeURL"].(func(string) template.URL)
	good := "data:image/png;base64,iVBORw0KGgo="
	if string(fn(good)) != good {
		t.Fatalf("png data URI rejected: %q", fn(good))
	}
	for _, bad := range []string{
		"javascript:alert(1)",
		"data:text/html;base64,AAAA",
		"data:image/png;base64,AAAA<script>",
		"https://example.com/x.png",
	} {
		if got := string(fn(bad)); got != "" {
			t.Fatalf("safeURL(%q) = %q", bad, got)
		}
	}
}

func rendererWithFuncs(t *testing.T) *Renderer {
	t.Helper()
	r, err := NewRenderer("/gui")
	if err != nil {
		t.Fatal(err)
	}
	return r
}
