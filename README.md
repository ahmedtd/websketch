# Websketch

A browser-based sketching app for pens and tablets. It needs a browser with
WebGPU. Try it at <https://ahmedtd.github.io/websketch/>, or run it yourself:

    go run .

Then open <http://localhost:8080>, or <http://localhost:8080/device-check> to
see whether a device can run it. While editing, serve files straight from disk:

    go run . --static-dir=webui/static

Run the server's tests with `go test ./...`. The painting engine's tests need a
browser: open <http://localhost:8080/tests>.

To run them faster, split them between tabs with `/tests?shard=0/4`,
`/tests?shard=1/4`, and so on.

## Hosting

The app is only static files, so it also runs without the Go server. Every push
to `main` publishes it to GitHub Pages, using `.github/workflows/pages.yml`. The
site lives in a subdirectory there, so URLs in the static files must be relative.

`go run ./cmd/build-site <directory>` makes the published copy. It differs only in
`sw.js`, the service worker, which gets a list of the files. With that, the app
works offline, and each release is downloaded as a whole before it is used. The
Go server leaves the list empty, so it always serves the current files.

## Controls

Files, export, reference images, guides and zoom are in the menu at the top right.

- **Draw:** pen, or the main mouse button. Fingers never draw. The eraser end of
  a pen always erases.
- **Move:** hold a pen barrel button, the middle or right mouse button, or the
  space bar, and drag. The wheel and one finger also work.
- **Zoom:** Ctrl and the wheel, pinch, `+` and `-`, or `0` for 100%.
- **Tools:** `P` pen, `N` pencil, `E` eraser, `A` airbrush. `[` and `]` change the
  size. Pressing harder makes the pencil darker as well as wider, for roughing in.
- **Fill:** `F`, then tap an area to color it. Lines on every visible layer are its
  edges, but only the selected layer changes. The area has to be closed.
- **Shapes:** `R` rectangle, `O` ellipse, `C` curve. Drag the handles to change the
  shape, or anywhere else to move it. It previews the selected brush, color and
  size. Enter draws it and Esc cancels. Curves work like the curve guide below.
- **Mask:** `M`, or Mask in the layer list, then draw, fill or use shapes to protect
  parts of the sketch, and erase to uncover them. Tinted parts can't change on any
  layer until the mask is turned off, inverted or cleared. It is never exported.
- **Reference images:** Add them from the menu, paste them, or drop them on the page.
  Drag one to move it, or a corner to scale it, and Delete removes it. `Done` goes
  back to drawing, and `I` or `Adjust` in the menu comes back to them. They sit behind
  every layer and are saved with the sketch, but never appear in exports.
- **Undo and redo:** Ctrl+Z and Ctrl+Shift+Z.
- **Files:** Ctrl+S saves, Ctrl+Shift+S saves as a new file, Ctrl+O opens.
- **Layers:** double-click a layer's name to rename it.
- **Animation:** turn on `Animated` for a layer to give it a drawing for each frame.
  The timeline then shows while that layer is selected. Tap an empty place to add
  a frame, tap a frame to select it, or drag it to another time. `,` and `.` go to
  the previous and next frame. Every animated layer shares the same frames, so
  adding, moving or deleting one affects them all. Onion-skinning shows the
  selected layer's previous and next drawings faintly, but never in exports.
- **Guides:** pick one in the menu. `S` turns snapping on and off:
  strokes then follow the shape, or whichever perspective line is closest to the
  way the pen has gone. `G` turns on and off dragging the guide's points; turn it
  off to start a stroke right on top of one. The arrow on one- and two-point
  perspectives sets which way is up. Guides are saved with the sketch, but never
  appear in exports.
- **Curves:** with `Adjust` on, double-tap a point to switch it between smooth and
  a sharp corner, or the curve to add a point there. Double-tap an end and drag to
  extend the curve. Tap a point to select it and show its control points, and
  Delete removes it.
- **Undo and guides:** changes to a guide's position or shape can be undone too.

The sketch is also autosaved in the browser, in one tab at a time. The file
format is described in `webui/static/sketch-file.js`.

## Using it from a tablet

The simplest way is to open <https://ahmedtd.github.io/websketch/>. On Android,
choose "Install app" or "Add to home screen" in Chrome's menu to use it as an app,
which also works offline. When there is a new version, the menu button shows a dot
and the menu offers to update. To test local
changes, note that browsers only allow WebGPU on `localhost` or over HTTPS.

**Android, over USB:** with USB debugging on, run `adb reverse tcp:8080 tcp:8080`,
then open `http://localhost:8080` on the tablet.

**Any tablet, over the network:** make a self-signed certificate for this
computer's address, and accept the browser's warning on the tablet.

    go run "$(go env GOROOT)/src/crypto/tls/generate_cert.go" --host=<address>
    go run . --listen=0.0.0.0:8443 --tls-cert=cert.pem --tls-key=key.pem

Then open `https://<address>:8443/device-check`.

## Third-party code

`webui/static/vendor` holds the unmodified React 18.3.1 UMD builds (MIT license).
