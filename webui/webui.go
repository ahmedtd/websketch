// Package webui serves the static files that make up the application.
package webui

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"path"
	"strings"
	"time"
)

//go:embed static
var staticFS embed.FS

// Static returns the embedded static files.
func Static() fs.FS {
	sub, err := fs.Sub(staticFS, "static")
	if err != nil {
		panic(err)
	}
	return sub
}

// contentTypes gives the content type for each kind of file we serve.  Files
// of any other kind are not served.  We don't use mime.TypeByExtension,
// because its answers depend on the host's /etc/mime.types.
var contentTypes = map[string]string{
	".css":         "text/css; charset=utf-8",
	".html":        "text/html; charset=utf-8",
	".js":          "text/javascript; charset=utf-8",
	".png":         "image/png",
	".svg":         "image/svg+xml",
	".webmanifest": "application/manifest+json",
	".wgsl":        "text/wgsl; charset=utf-8",
}

// pages maps the paths of HTML pages to the files that hold them.
var pages = map[string]string{
	"/":             "index.html",
	"/device-check": "device-check.html",
	"/tests":        "tests.html",
}

type handler struct {
	files fs.FS
}

// NewHandler returns a handler that serves the application from files.
func NewHandler(files fs.FS) http.Handler {
	return &handler{files: files}
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}

	name, ok := pages[r.URL.Path]
	if !ok {
		name = strings.TrimPrefix(r.URL.Path, "/")
	}
	contentType, ok := contentTypes[path.Ext(name)]
	if !ok || !fs.ValidPath(name) {
		http.NotFound(w, r)
		return
	}

	content, err := fs.ReadFile(h.files, name)
	if errors.Is(err, fs.ErrNotExist) {
		http.NotFound(w, r)
		return
	} else if err != nil {
		slog.ErrorContext(r.Context(), "Error reading static file", slog.String("name", name), slog.Any("err", err))
		http.Error(w, "Internal Error", http.StatusInternalServerError)
		return
	}

	// Modules import each other by plain path, so make the browser revalidate
	// every file.  Otherwise it could mix files from different builds.
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("ETag", fmt.Sprintf(`"%x"`, sha256.Sum256(content)))
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(content))
}
