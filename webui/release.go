package webui

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

const serviceWorker = "sw.js"

// WriteRelease copies files to a new directory, and tells the copy of the
// service worker which files it should keep for use offline.
func WriteRelease(files fs.FS, dir string) error {
	hashes := map[string]string{}
	err := fs.WalkDir(files, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || name == serviceWorker {
			return err
		}
		content, err := fs.ReadFile(files, name)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(content)
		hashes[name] = base64.StdEncoding.EncodeToString(sum[:])
		return nil
	})
	if err != nil {
		return fmt.Errorf("while hashing files: %w", err)
	}

	// Map keys are written in order, so the same files give the same release.
	list, err := json.MarshalIndent(hashes, "", "  ")
	if err != nil {
		return fmt.Errorf("while listing files: %w", err)
	}
	worker, err := fs.ReadFile(files, serviceWorker)
	if err != nil {
		return fmt.Errorf("while reading the service worker: %w", err)
	}
	for _, change := range []struct{ from, to string }{
		{"const FILES = {};", fmt.Sprintf("const FILES = %s;", list)},
		{"const RELEASE = '';", fmt.Sprintf("const RELEASE = '%x';", sha256.Sum256(list))},
	} {
		if bytes.Count(worker, []byte(change.from)) != 1 {
			return fmt.Errorf("%s doesn't have exactly one %q", serviceWorker, change.from)
		}
		worker = bytes.Replace(worker, []byte(change.from), []byte(change.to), 1)
	}

	// This refuses to overwrite files.
	if err := os.CopyFS(dir, files); err != nil {
		return fmt.Errorf("while copying files: %w", err)
	}
	if err := os.WriteFile(filepath.Join(dir, serviceWorker), worker, 0o644); err != nil {
		return fmt.Errorf("while writing the service worker: %w", err)
	}
	return nil
}
