package webui

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"path"
	"regexp"
	"strings"
	"testing"
)

func do(method, target, ifNoneMatch string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "/", nil)
	r.URL.Path = target
	if ifNoneMatch != "" {
		r.Header.Set("If-None-Match", ifNoneMatch)
	}
	w := httptest.NewRecorder()
	NewHandler(Static()).ServeHTTP(w, r)
	return w
}

func TestRoutes(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		code         int
		contentType  string
	}{
		{"GET", "/", 200, "text/html; charset=utf-8"},
		{"HEAD", "/", 200, "text/html; charset=utf-8"},
		{"GET", "/device-check", 200, "text/html; charset=utf-8"},
		{"GET", "/tests", 200, "text/html; charset=utf-8"},
		{"GET", "/app.js", 200, "text/javascript; charset=utf-8"},
		{"GET", "/shaders/device-check.wgsl", 200, "text/wgsl; charset=utf-8"},
		{"GET", "/missing.js", 404, ""},
		{"GET", "/shaders", 404, ""},
		{"GET", "/shaders/", 404, ""},
		{"GET", "/../webui.go", 404, ""},
		{"GET", "/../static/app.js", 404, ""},
		{"POST", "/", 405, ""},
	} {
		w := do(tc.method, tc.path, "")
		if w.Code != tc.code {
			t.Errorf("%s %s: got status %d, want %d", tc.method, tc.path, w.Code, tc.code)
		}
		if got := w.Header().Get("Content-Type"); tc.contentType != "" && got != tc.contentType {
			t.Errorf("%s %s: got content type %q, want %q", tc.method, tc.path, got, tc.contentType)
		}
	}
}

func TestEveryEmbeddedFileIsServable(t *testing.T) {
	err := fs.WalkDir(Static(), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if contentTypes[path.Ext(name)] == "" {
			t.Errorf("no content type for %s", name)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestRevalidation(t *testing.T) {
	etag := do("GET", "/app.js", "").Header().Get("ETag")
	if w := do("GET", "/app.js", etag); w.Code != http.StatusNotModified {
		t.Errorf("matching ETag: got status %d, want 304", w.Code)
	}
	if w := do("GET", "/app.js", `"other"`); w.Code != http.StatusOK {
		t.Errorf("stale ETag: got status %d, want 200", w.Code)
	}
}

// GitHub Pages serves the files from a subdirectory, where URLs that start
// with a slash would miss them.
func TestURLsAreRelative(t *testing.T) {
	rooted := regexp.MustCompile("(from |import |import\\(|fetch\\(|loadShader\\(device, |href[=:] ?|src[=:] ?|url\\()[\"'`]?/")
	files := Static()
	err := fs.WalkDir(files, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if name == "vendor" {
			return fs.SkipDir
		}
		if d.IsDir() {
			return nil
		}
		content, err := fs.ReadFile(files, name)
		if err != nil {
			return err
		}
		for i, line := range strings.Split(string(content), "\n") {
			if rooted.MatchString(line) {
				t.Errorf("%s:%d: URL is not relative: %s", name, i+1, strings.TrimSpace(line))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
