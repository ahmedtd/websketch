// The mapping between the canvas on screen and the sketch.
//
// World coordinates are measured in tile pixels.  At a scale of 1, one of them
// is one physical pixel on screen.

export const MIN_SCALE = 1 / 32;
export const MAX_SCALE = 32;

export class View {
  constructor() {
    // The world position of the canvas's top left corner.
    this.x = 0;
    this.y = 0;
    // Screen pixels per world pixel.
    this.scale = 1;
  }

  toWorld(px, py) {
    return {x: this.x + px / this.scale, y: this.y + py / this.scale};
  }

  // panBy moves the sketch by a distance in screen pixels.
  panBy(dx, dy) {
    this.x -= dx / this.scale;
    this.y -= dy / this.scale;
  }

  // zoomTo changes the scale, keeping the world point under (px, py) in place.
  zoomTo(scale, px, py) {
    const fixed = this.toWorld(px, py);
    this.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
    this.x = fixed.x - px / this.scale;
    this.y = fixed.y - py / this.scale;
  }
}
