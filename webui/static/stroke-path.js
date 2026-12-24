// Turns pen samples into smooth, variable-width line segments.

// How far a flattened curve may stray from the real one, in world pixels.
const FLATNESS = 0.1;

// How quickly the line follows changes in pressure; 1 is immediately.
const PRESSURE_FOLLOW = 0.6;

const mix = (a, b, t) => a + (b - a) * t;
const FIELDS = ['x', 'y', 'p', 'tiltX', 'tiltY'];

// blend returns the point given by fn, applied to each field of a point.
function blend(fn) {
  const point = {};
  for (const field of FIELDS) {
    point[field] = fn(field);
  }
  return point;
}

const midpoint = (a, b) => blend(field => mix(a[field], b[field], 0.5));

// StrokePath fits quadratic curves through the midpoints between samples, with
// the samples themselves as control points.  The line therefore runs half a
// sample behind the pen until finish is called.
//
// Its methods return lists of new segments {a, b}, whose ends are {x, y, p,
// tiltX, tiltY}.  p is pressure.  The tilt is the shadow on the paper of a pen
// of length 1, so it is (0, 0) for an upright pen.  A dot, made by pressing
// without moving, is a segment whose ends are the same object.
export class StrokePath {
  constructor() {
    this.last = null;  // The latest sample.
    this.end = null;   // Where the segments so far stop.
  }

  add(x, y, pressure, tiltX = 0, tiltY = 0) {
    if (!this.last) {
      this.last = this.end = {x, y, p: pressure, tiltX, tiltY};
      return [{a: this.last, b: this.last}];
    }

    const previous = this.last;
    const p = mix(previous.p, pressure, PRESSURE_FOLLOW);
    if (Math.hypot(x - previous.x, y - previous.y) < 0.1) {
      // Pressing harder without moving widens the line in place.
      this.last = {x: previous.x, y: previous.y, p, tiltX, tiltY};
      return [{a: this.last, b: this.last}];
    }

    this.last = {x, y, p, tiltX, tiltY};
    return this.curveTo(previous, midpoint(previous, this.last));
  }

  finish() {
    if (!this.last || this.end === this.last) {
      return [];
    }
    const segment = {a: this.end, b: this.last};
    this.end = this.last;
    return [segment];
  }

  curveTo(control, to) {
    const from = this.end;
    const deviation = Math.hypot(from.x - 2 * control.x + to.x, from.y - 2 * control.y + to.y) / 4;
    const count = Math.min(64, Math.max(1, Math.ceil(Math.sqrt(deviation / FLATNESS))));
    const at = (field, t) => mix(mix(from[field], control[field], t), mix(control[field], to[field], t), t);

    const segments = [];
    let a = from;
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      const b = i === count ? to : blend(field => at(field, t));
      segments.push({a, b});
      a = b;
    }
    this.end = to;
    return segments;
  }
}
