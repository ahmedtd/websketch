// Command websketch serves the websketch drawing application.
package main

import (
	"context"
	"errors"
	"flag"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"websketch/webui"
)

var (
	listen    = flag.String("listen", "127.0.0.1:8080", "Where should we listen for incoming connections?")
	tlsCert   = flag.String("tls-cert", "", "PEM certificate file.  If set, serve HTTPS.  Browsers only expose WebGPU to secure contexts, so this is needed to use the app from another device.")
	tlsKey    = flag.String("tls-key", "", "PEM private key file.  Must be set together with --tls-cert.")
	staticDir = flag.String("static-dir", "", "Serve static files from this directory instead of the copies embedded in the binary.  Useful during development.")
)

func main() {
	flag.Parse()
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))

	if err := run(); err != nil {
		slog.Error("Exiting", slog.Any("err", err))
		os.Exit(1)
	}
}

func run() error {
	if (*tlsCert == "") != (*tlsKey == "") {
		return errors.New("--tls-cert and --tls-key must be set together")
	}

	var files fs.FS = webui.Static()
	if *staticDir != "" {
		files = os.DirFS(*staticDir)
	}

	server := &http.Server{
		Addr:           *listen,
		Handler:        webui.NewHandler(files),
		ReadTimeout:    30 * time.Second,
		WriteTimeout:   30 * time.Second,
		MaxHeaderBytes: 1 << 20,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	serveErr := make(chan error, 1)
	go func() {
		slog.Info("Listening", slog.String("listen", *listen), slog.Bool("tls", *tlsCert != ""))
		if *tlsCert != "" {
			serveErr <- server.ListenAndServeTLS(*tlsCert, *tlsKey)
		} else {
			serveErr <- server.ListenAndServe()
		}
	}()

	select {
	case err := <-serveErr:
		return err
	case <-ctx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return server.Shutdown(shutdownCtx)
}
