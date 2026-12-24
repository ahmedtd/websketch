// Command build-site writes the static files to a directory, ready to be
// published as a release that works offline.
//
//	go run ./cmd/build-site <directory>
package main

import (
	"fmt"
	"os"

	"websketch/webui"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: build-site <directory>")
		os.Exit(2)
	}
	if err := webui.WriteRelease(webui.Static(), os.Args[1]); err != nil {
		fmt.Fprintln(os.Stderr, "Error writing the site:", err)
		os.Exit(1)
	}
}
