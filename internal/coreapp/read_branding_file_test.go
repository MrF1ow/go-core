package coreapp

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReadBrandingFile_RegularFiles(t *testing.T) {
	dir := t.TempDir()
	svg := filepath.Join(dir, "logo.svg")
	if err := os.WriteFile(svg, []byte("<svg></svg>"), 0o600); err != nil {
		t.Fatal(err)
	}
	ico := filepath.Join(dir, "favicon.ico")
	if err := os.WriteFile(ico, []byte{0, 1, 2, 3}, 0o600); err != nil {
		t.Fatal(err)
	}
	png := filepath.Join(dir, "mark.bin")
	if err := os.WriteFile(png, []byte("\x89PNG\r\n\x1a\nrest"), 0o600); err != nil {
		t.Fatal(err)
	}

	data, ctype, err := readBrandingFile(svg + "/./")
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "<svg></svg>" || ctype != "image/svg+xml" {
		t.Fatalf("svg: %q %q", data, ctype)
	}

	data, ctype, err = readBrandingFile(ico)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) != 4 || ctype != "image/x-icon" {
		t.Fatalf("ico: %q %q", data, ctype)
	}

	data, ctype, err = readBrandingFile(png)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "\x89PNG\r\n\x1a\nrest" || ctype != "image/png" {
		t.Fatalf("png: %q %q", data, ctype)
	}
}

func TestReadBrandingFile_RejectsDevice(t *testing.T) {
	if _, err := os.Stat("/dev/zero"); err != nil {
		t.Skip("/dev/zero not available")
	}
	if _, _, err := readBrandingFile("/dev/zero"); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("device: %v", err)
	}
}

func TestReadBrandingFile_RejectsDirectoryAndMissing(t *testing.T) {
	dir := t.TempDir()
	if _, _, err := readBrandingFile(dir); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("directory: %v", err)
	}
	if _, _, err := readBrandingFile(filepath.Join(dir, "missing.png")); err == nil {
		t.Fatal("expected error for missing file")
	}
}
