// Package web provides the embedded admin GUI assets and HTML template renderer
// used by the go-core admin interface.
package web

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"html/template"
	"io/fs"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gin-gonic/gin/render"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

//go:embed templates
var templateFS embed.FS

// TemplateData is the standard data structure passed to all templates.
// Handlers populate specific fields; the renderer ensures defaults.
type TemplateData struct {
	// Page metadata
	ActivePage string

	// Auth context (set by middleware)
	AdminUsername string
	AdminID       string

	// CSRF token (set by CSRF middleware)
	CSRFToken string

	// Flash messages
	FlashSuccess string
	FlashError   string

	// Login-specific fields
	Error    string // Login error message
	Username string // Pre-filled username on login error
	Redirect string // Post-login redirect URL

	// 2FA-specific fields
	TempToken   string // Temporary token for 2FA login verification
	TwoFAMethod string // "totp" or "email" — which 2FA method is required

	// Theme is the active UI theme: "light" or "dark".
	// Read from the gui_theme cookie via web.GetTheme(c).
	Theme string

	// Branding (auto-populated by Renderer from resolved config)
	OrgName          string
	LogoURL          string
	PrimaryColor     string
	SecondaryColor   string
	BorderRadius     string
	SidebarColor     string
	SidebarTextColor string
	CustomCSS        template.CSS
	FaviconURL       string

	// Page-specific data (each page can put arbitrary data here)
	Data interface{}

	NavGroups []NavGroup
	can       func(resource, action string) bool
}

// Can reports a resource:action grant. Nil can denies, so a forgotten
// page() constructor paints an empty nav instead of a full one.
func (td TemplateData) Can(resource, action string) bool {
	if td.can == nil {
		return false
	}
	return td.can(resource, action)
}

// AttachCan stamps the grant checker and computed nav onto a layout root.
func AttachCan(td TemplateData, basePath string, can func(string, string) bool) TemplateData {
	td.can = can
	td.NavGroups = buildNav(basePath, can)
	return td
}

// Renderer implements gin's render.HTMLRender interface using embedded templates.
type Renderer struct {
	templates map[string]*template.Template
	funcMap   template.FuncMap
	branding  ResolvedBranding
	basePath  string // URL path prefix for admin GUI (e.g. "/gui", "/admin")
}

// NewRenderer creates a Renderer by parsing all embedded templates.
// Layout templates are combined with each page template so that
// {{template "base" .}} works from page templates.
// basePath is the URL prefix for the admin GUI (e.g. "/gui", "/admin").
func NewRenderer(basePath string) (*Renderer, error) {
	r := &Renderer{
		templates: make(map[string]*template.Template),
		basePath:  basePath,
	}
	r.funcMap = r.defaultFuncMap()

	if err := r.parseTemplates(); err != nil {
		return nil, fmt.Errorf("failed to parse templates: %w", err)
	}

	return r, nil
}

// SetBranding stores the resolved branding config. Call once during initialization.
func (r *Renderer) SetBranding(b ResolvedBranding) {
	r.branding = b
}

// Instance returns a render.Render for a specific template name and data.
// This satisfies the render.HTMLRender interface.
func (r *Renderer) Instance(name string, data interface{}) render.Render {
	tmpl, ok := r.templates[name]
	if !ok {
		return &HTMLRender{
			Template: nil,
			Name:     name,
			Data:     data,
		}
	}

	data = r.applyBranding(data)

	return &HTMLRender{
		Template: tmpl,
		Name:     name,
		Data:     data,
	}
}

func (r *Renderer) applyBranding(data interface{}) interface{} {
	inject := func(td *TemplateData) {
		td.OrgName = r.branding.OrgName
		td.LogoURL = r.branding.LogoURL
		td.PrimaryColor = r.branding.PrimaryColor
		td.SecondaryColor = r.branding.SecondaryColor
		td.BorderRadius = r.branding.BorderRadius
		td.SidebarColor = r.branding.SidebarColor
		td.SidebarTextColor = r.branding.SidebarTextColor
		td.CustomCSS = brandingCSS(r.branding.CustomCSS)
		td.FaviconURL = r.branding.FaviconURL
	}

	switch td := data.(type) {
	case TemplateData:
		inject(&td)
		return td
	case *TemplateData:
		inject(td)
		return td
	case gin.H:
		r.fillMapBranding(map[string]any(td))
		return td
	case map[string]any:
		r.fillMapBranding(td)
		return td
	default:
		return data
	}
}

func mapValueEmpty(m map[string]any, key string) bool {
	v, ok := m[key]
	if !ok || v == nil {
		return true
	}
	switch t := v.(type) {
	case string:
		return t == ""
	case template.CSS:
		return t == ""
	default:
		return false
	}
}

func brandingCSS(css string) template.CSS {
	return template.CSS(css) // #nosec G203 -- CustomCSS is written into a style element, so ">" must not become "&gt;". validateBranding rejects "</style", "<script", and "javascript:" before SetBranding.
}

func pngDataURI(s string) bool {
	const prefix = "data:image/png;base64,"
	if !strings.HasPrefix(s, prefix) {
		return false
	}
	for _, c := range s[len(prefix):] {
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/', c == '=':
		default:
			return false
		}
	}
	return true
}

func (r *Renderer) fillMapBranding(m map[string]any) {
	if mapValueEmpty(m, "FaviconURL") {
		m["FaviconURL"] = r.branding.FaviconURL
	}
	if mapValueEmpty(m, "CustomCSS") {
		m["CustomCSS"] = brandingCSS(r.branding.CustomCSS)
	}
	if mapValueEmpty(m, "PrimaryColor") {
		m["PrimaryColor"] = r.branding.PrimaryColor
	}
	if mapValueEmpty(m, "BorderRadius") {
		m["BorderRadius"] = r.branding.BorderRadius
	}
}

// parseTemplates reads layout and page templates from the embedded FS.
// Each page template is cloned from the layout set so it can use {{template "base" .}}.
func (r *Renderer) parseTemplates() error {
	// Parse all layout files
	layoutFiles, err := fs.Glob(templateFS, "templates/layouts/*.tmpl")
	if err != nil {
		return fmt.Errorf("failed to glob layouts: %w", err)
	}

	// Parse all partial files
	partialFiles, err := fs.Glob(templateFS, "templates/partials/*.tmpl")
	if err != nil {
		return fmt.Errorf("failed to glob partials: %w", err)
	}

	// Combine layouts + partials as the base template set
	baseFiles := append(layoutFiles, partialFiles...)

	// Parse each page template individually, combined with layouts + partials
	pageFiles, err := fs.Glob(templateFS, "templates/pages/*.tmpl")
	if err != nil {
		return fmt.Errorf("failed to glob pages: %w", err)
	}

	for _, pageFile := range pageFiles {
		// Extract the template name from the filename: "templates/pages/login.tmpl" -> "login"
		name := strings.TrimPrefix(pageFile, "templates/pages/")
		name = strings.TrimSuffix(name, ".tmpl")

		// Create a new template set with functions, parse base files + this page file
		files := append([]string{pageFile}, baseFiles...)
		tmpl, err := template.New(name).Funcs(r.funcMap).ParseFS(templateFS, files...)
		if err != nil {
			return fmt.Errorf("failed to parse template %q: %w", name, err)
		}

		r.templates[name] = tmpl
	}

	// Register partials as standalone templates for HTMX fragment responses.
	// All partial files are parsed together so partials can reference each other.
	// They are rendered without the base layout — just the partial's define block.
	for _, partialFile := range partialFiles {
		name := strings.TrimPrefix(partialFile, "templates/partials/")
		name = strings.TrimSuffix(name, ".tmpl")

		tmpl, err := template.New(name).Funcs(r.funcMap).ParseFS(templateFS, partialFiles...)
		if err != nil {
			return fmt.Errorf("failed to parse partial template %q: %w", name, err)
		}

		r.templates[name] = tmpl
	}

	return nil
}

// defaultFuncMap returns template helper functions available in all templates.
func (r *Renderer) defaultFuncMap() template.FuncMap {
	bp := r.basePath
	return template.FuncMap{
		"basePath": func() string { return bp },
		// Date/time formatting
		"formatDate": func(t time.Time) string {
			return t.Format("Jan 02, 2006")
		},
		"formatDateTime": func(t time.Time) string {
			return t.Format("Jan 02, 2006 15:04")
		},
		"formatDateTimeFull": func(t time.Time) string {
			return t.Format("Jan 02, 2006 15:04:05 MST")
		},
		"timeAgo": func(t time.Time) string {
			d := time.Since(t)
			switch {
			case d < time.Minute:
				return "just now"
			case d < time.Hour:
				m := int(d.Minutes())
				if m == 1 {
					return "1 minute ago"
				}
				return fmt.Sprintf("%d minutes ago", m)
			case d < 24*time.Hour:
				h := int(d.Hours())
				if h == 1 {
					return "1 hour ago"
				}
				return fmt.Sprintf("%d hours ago", h)
			default:
				days := int(d.Hours() / 24)
				if days == 1 {
					return "1 day ago"
				}
				return fmt.Sprintf("%d days ago", days)
			}
		},

		// String helpers
		"upper": strings.ToUpper,
		"lower": strings.ToLower,
		"title": cases.Title(language.English).String,

		"safeURL": func(s string) template.URL {
			if !pngDataURI(s) {
				return ""
			}
			return template.URL(s) // #nosec G203 -- pngDataURI allows only data:image/png;base64 with a standard base64 payload. html/template strips data: URLs unless the value is template.URL.
		},

		// Comparison helpers for templates
		"eq": func(a, b interface{}) bool {
			return fmt.Sprintf("%v", a) == fmt.Sprintf("%v", b)
		},

		// Pointer dereference (useful for *time.Time with timeAgo)
		"deref": func(t *time.Time) time.Time {
			if t == nil {
				return time.Time{}
			}
			return *t
		},

		// Check if a *time.Time is in the past (for expiration checks)
		"isExpired": func(t *time.Time) bool {
			if t == nil {
				return false
			}
			return t.Before(time.Now())
		},

		// Arithmetic (useful for pagination)
		"add": func(a, b int) int {
			return a + b
		},
		"sub": func(a, b int) int {
			return a - b
		},

		// splitScopes splits a comma-separated scope string into a []string for range iteration.
		"splitScopes": func(s string) []string {
			s = strings.TrimSpace(s)
			if s == "" {
				return nil
			}
			parts := strings.Split(s, ",")
			out := make([]string, 0, len(parts))
			for _, p := range parts {
				p = strings.TrimSpace(p)
				if p != "" {
					out = append(out, p)
				}
			}
			return out
		},

		// truncate shortens a string to at most n characters, appending "…" if cut.
		"truncate": func(s string, n int) string {
			runes := []rune(s)
			if len(runes) <= n {
				return s
			}
			return string(runes[:n]) + "…"
		},

		"toJSON": func(v interface{}) template.JS {
			b, err := json.Marshal(v)
			if err != nil {
				return "null"
			}
			var buf bytes.Buffer
			json.HTMLEscape(&buf, b)
			return template.JS(buf.String()) // #nosec G203 -- buf is json.Marshal output after json.HTMLEscape. template.JS is required so the script context does not quote the JSON.
		},
	}
}

// HTMLRender implements gin's render.Render interface for a single template execution.
type HTMLRender struct {
	Template *template.Template
	Name     string
	Data     interface{}
}

// Render writes the template to the response writer.
func (h *HTMLRender) Render(w http.ResponseWriter) error {
	h.WriteContentType(w)
	if h.Template == nil {
		return fmt.Errorf("template %q not found", h.Name)
	}
	return h.Template.ExecuteTemplate(w, h.Name, h.Data)
}

// WriteContentType sets the Content-Type header.
func (h *HTMLRender) WriteContentType(w http.ResponseWriter) {
	header := w.Header()
	if val := header["Content-Type"]; len(val) == 0 {
		header["Content-Type"] = []string{"text/html; charset=utf-8"}
	}
}
